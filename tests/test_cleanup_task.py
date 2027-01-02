from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import botocore.auth
import freezegun.api
import pytest
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials
from botocore.exceptions import ClientError
from freezegun.api import FrozenDateTimeFactory
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from viewport import background_tasks
from viewport.auth_utils import authsettings
from viewport.background_tasks import PhotoCleanupBusyError, _delete_photo_data_impl, cleanup_orphaned_uploads_task
from viewport.models.gallery import Gallery, Photo, PhotoUploadStatus
from viewport.models.user import User
from viewport.s3_utils import get_s3_client, get_s3_settings


@pytest.fixture
def engine(sync_engine):
    return sync_engine


@pytest.fixture(autouse=True)
def real_s3_signing_clock(monkeypatch):
    # RustFS uses wall time to validate SigV4; keep application time frozen.
    def signing_datetime(remove_tzinfo=True):
        now = freezegun.api.real_datetime.now(UTC)
        return now.replace(tzinfo=None) if remove_tzinfo else now

    monkeypatch.setattr(botocore.auth, "get_current_datetime", signing_datetime)


def test_s3_signing_uses_wall_time_while_application_time_stays_frozen(freezer):
    frozen_time = datetime(2025, 1, 1, 12, tzinfo=UTC)
    freezer.move_to(frozen_time)
    signer = botocore.auth.SigV4Auth(Credentials("test-key", "test-secret"), "s3", "us-east-1")

    for elapsed in (timedelta(), timedelta(hours=1, minutes=1)):
        freezer.tick(elapsed)
        assert datetime.now(UTC) == frozen_time + elapsed
        before = freezegun.api.real_datetime.now(UTC).strftime(botocore.auth.SIGV4_TIMESTAMP)
        request = AWSRequest(method="PUT", url="https://s3.example.test/bucket/photo.jpg", data=b"dummy")
        signer.add_auth(request)
        after = freezegun.api.real_datetime.now(UTC).strftime(botocore.auth.SIGV4_TIMESTAMP)
        assert before <= request.headers["X-Amz-Date"] <= after
        assert datetime.now(UTC) == frozen_time + elapsed


class TestCleanupTask:
    def test_cleanup_orphaned_uploads_task(self, engine, s3_container, freezer: FrozenDateTimeFactory):
        # 0. Set initial time
        initial_time = datetime(2025, 1, 1, 12, 0, 0, tzinfo=UTC)
        freezer.move_to(initial_time)

        # Setup: Create a user and a gallery
        with Session(engine) as session:
            user = User(email=f"cleanup-{uuid4()}@example.com", password_hash="hashed", display_name="cleanup")
            session.add(user)
            session.flush()

            gallery = Gallery(owner_id=user.id, name="Test Gallery")
            session.add(gallery)
            session.flush()

            # Capture IDs before commit
            gallery_id = gallery.id

            # 1. Create a photo that will become orphaned
            orphaned_photo = Photo(
                id=uuid4(),
                gallery_id=gallery_id,
                status=PhotoUploadStatus.PENDING,
                object_key=f"{gallery_id}/old.jpg",
                thumbnail_object_key=f"{gallery_id}/old.jpg",
                file_size=100,
            )
            session.add(orphaned_photo)

            # 1.1 Create a failed photo that should also be cleaned up
            failed_photo = Photo(
                id=uuid4(),
                gallery_id=gallery_id,
                status=PhotoUploadStatus.FAILED,
                object_key=f"{gallery_id}/failed.jpg",
                thumbnail_object_key=f"{gallery_id}/failed_thumb.jpg",
                publication_object_key=f"{gallery_id}/failed_publication.jpg",
                publication_file_size=5,
                file_size=100,
            )
            session.add(failed_photo)
            session.commit()

            orphaned_id = orphaned_photo.id
            orphaned_key = orphaned_photo.object_key
            failed_id = failed_photo.id
            failed_key = failed_photo.object_key
            failed_thumb_key = failed_photo.thumbnail_object_key
            failed_publication_key = failed_photo.publication_object_key

        # Upload dummy files to S3
        s3_client = get_s3_client()
        bucket = get_s3_settings().bucket
        s3_client.put_object(Bucket=bucket, Key=orphaned_key, Body=b"dummy")
        s3_client.put_object(Bucket=bucket, Key=failed_key, Body=b"dummy")
        s3_client.put_object(Bucket=bucket, Key=failed_thumb_key, Body=b"dummy")
        s3_client.put_object(Bucket=bucket, Key=failed_publication_key, Body=b"dummy")

        # 2. Verify it's NOT deleted yet if we run cleanup now (it's new)
        result = cleanup_orphaned_uploads_task()
        assert result["deleted_count"] == 0

        with Session(engine) as session:
            assert session.get(Photo, orphaned_id) is not None
            assert session.get(Photo, failed_id) is not None

        # 3. Simulate time passing (1 hour and 1 minute)
        freezer.tick(timedelta(hours=1, minutes=1))

        # 4. Create another recent PENDING photo (should NOT be deleted)
        with Session(engine) as session:
            recent_photo = Photo(
                id=uuid4(),
                gallery_id=gallery_id,
                status=PhotoUploadStatus.PENDING,
                object_key=f"{gallery_id}/recent.jpg",
                thumbnail_object_key=f"{gallery_id}/recent.jpg",
                file_size=100,
            )
            session.add(recent_photo)
            session.commit()
            recent_id = recent_photo.id
            recent_key = recent_photo.object_key

        s3_client.put_object(Bucket=bucket, Key=recent_key, Body=b"dummy")

        # 5. Run the cleanup task again
        result = cleanup_orphaned_uploads_task()
        assert result["deleted_count"] >= 2  # At least orphaned and failed

        # 6. Verify results
        with Session(engine) as session:
            # Orphaned photo should be gone
            assert session.get(Photo, orphaned_id) is None
            # Failed photo should be gone
            assert session.get(Photo, failed_id) is None
            # Recent photo should still exist
            assert session.get(Photo, recent_id) is not None

        # Verify S3 cleanup
        for key in [orphaned_key, failed_key, failed_thumb_key, failed_publication_key]:
            try:
                s3_client.head_object(Bucket=bucket, Key=key)
                pytest.fail(f"S3 object {key} should have been deleted")
            except Exception as e:
                if "404" not in str(e) and "NoSuchKey" not in str(e):
                    raise e

        # Recent S3 object should still exist
        s3_client.head_object(Bucket=bucket, Key=recent_key)

    def test_cleanup_releases_reserved_only_for_pending(self, engine, s3_container, freezer: FrozenDateTimeFactory):
        initial_time = datetime(2025, 2, 1, 10, 0, 0, tzinfo=UTC)
        freezer.move_to(initial_time)

        with Session(engine) as session:
            user = User(
                email=f"cleanup-reserved-{uuid4()}@example.com",
                password_hash="hashed",
                display_name="cleanup",
                storage_reserved=150,
                storage_used=120,
            )
            session.add(user)
            session.flush()

            gallery = Gallery(owner_id=user.id, name="Reserved Cleanup Gallery")
            session.add(gallery)
            session.flush()

            pending_photo = Photo(
                id=uuid4(),
                gallery_id=gallery.id,
                status=PhotoUploadStatus.PENDING,
                object_key=f"{gallery.id}/pending-old.jpg",
                thumbnail_object_key=f"{gallery.id}/pending-old.jpg",
                file_size=100,
            )
            failed_photo = Photo(
                id=uuid4(),
                gallery_id=gallery.id,
                status=PhotoUploadStatus.FAILED,
                object_key=f"{gallery.id}/failed-old.jpg",
                thumbnail_object_key=f"{gallery.id}/failed-old-thumb.jpg",
                file_size=100,
            )
            session.add(pending_photo)
            session.add(failed_photo)
            session.commit()

            pending_key = pending_photo.object_key
            failed_key = failed_photo.object_key
            failed_thumb_key = failed_photo.thumbnail_object_key
            user_id = user.id

        s3_client = get_s3_client()
        bucket = get_s3_settings().bucket
        s3_client.put_object(Bucket=bucket, Key=pending_key, Body=b"dummy")
        s3_client.put_object(Bucket=bucket, Key=failed_key, Body=b"dummy")
        s3_client.put_object(Bucket=bucket, Key=failed_thumb_key, Body=b"dummy")

        freezer.tick(timedelta(hours=1, minutes=5))

        result = cleanup_orphaned_uploads_task()
        assert result["deleted_count"] == 2

        with Session(engine) as session:
            refreshed_user = session.get(User, user_id)
            assert refreshed_user is not None
            assert refreshed_user.storage_reserved == 50
            assert refreshed_user.storage_used == 120

    def test_abort_failure_does_not_starve_later_cleanup_batches(self, engine, s3_container, freezer, monkeypatch):
        now = datetime(2025, 2, 1, 10, tzinfo=UTC)
        freezer.move_to(now)
        s3 = get_s3_client()
        bucket = get_s3_settings().bucket
        with Session(engine, expire_on_commit=False) as db:
            owner = User(email=f"cleanup-{uuid4()}@example.com", password_hash="hashed", storage_reserved=252)
            db.add(owner)
            db.flush()
            gallery = Gallery(owner_id=owner.id, name="Expired uploads")
            db.add(gallery)
            db.flush()
            broken_key = f"{gallery.id}/old.mp4"
            upload_id = s3.create_multipart_upload(Bucket=bucket, Key=broken_key)["UploadId"]
            broken = Photo(
                gallery_id=gallery.id,
                object_key=broken_key,
                thumbnail_object_key=broken_key,
                file_size=1,
                status=PhotoUploadStatus.PENDING,
                uploaded_at=now - timedelta(hours=2),
                multipart_upload_id=upload_id,
                multipart_operation="completing",
                multipart_operation_token=uuid4(),
                multipart_operation_until=now.replace(tzinfo=None) + timedelta(minutes=1),
            )
            db.add(broken)
            db.add_all(
                Photo(
                    gallery_id=gallery.id,
                    object_key=f"{gallery.id}/{i}.jpg",
                    thumbnail_object_key=f"{gallery.id}/{i}.jpg",
                    file_size=1,
                    status=PhotoUploadStatus.PENDING,
                    upload_expires_at=now.replace(tzinfo=None) + timedelta(minutes=1),
                    uploaded_at=now - timedelta(hours=1),
                )
                for i in range(251)
            )
            db.commit()

        abort = s3.abort_multipart_upload
        calls = []

        def deny_abort(**kwargs):
            calls.append(kwargs["Key"])
            raise ClientError({"Error": {"Code": "AccessDenied"}}, "AbortMultipartUpload")

        monkeypatch.setattr(background_tasks, "get_s3_client", lambda: s3)
        monkeypatch.setattr(s3, "abort_multipart_upload", deny_abort)
        with pytest.raises(PhotoCleanupBusyError):
            _delete_photo_data_impl(str(broken.id), str(gallery.id), str(owner.id))
        # The live completion lease and unexpired image uploads are untouched.
        assert cleanup_orphaned_uploads_task.run()["deleted_count"] == 0
        assert calls == []

        freezer.tick(timedelta(minutes=2))
        assert cleanup_orphaned_uploads_task.run()["deleted_count"] == 251
        assert calls == [broken_key]
        with Session(engine) as db:
            retained = db.get_one(Photo, broken.id)
            assert retained.multipart_upload_id == upload_id
            assert retained.multipart_operation == "cleaning"
            assert db.get_one(User, owner.id).storage_reserved == 1
            assert db.scalar(select(func.count()).select_from(Photo)) == 1
        assert cleanup_orphaned_uploads_task.run()["deleted_count"] == 0
        assert calls == [broken_key]

        monkeypatch.setattr(s3, "abort_multipart_upload", abort)
        freezer.tick(timedelta(hours=1))
        assert cleanup_orphaned_uploads_task.run()["deleted_count"] == 1
        assert not s3.list_multipart_uploads(Bucket=bucket, Prefix=broken_key).get("Uploads")
        with Session(engine) as db:
            assert db.get(Photo, broken.id) is None
            assert db.get_one(User, owner.id).storage_reserved == 0

    def test_pending_replay_renews_lease_without_reserving_again_and_cleanup_cannot_resurrect_it(
        self,
        authenticated_client,
        gallery_id_fixture,
        engine,
        s3_container,
        freezer: FrozenDateTimeFactory,
        monkeypatch,
        test_user_data,
    ):
        monkeypatch.setattr(authsettings, "access_token_expire_minutes", 120)
        login = authenticated_client.post("/auth/login", json=test_user_data)
        assert login.status_code == 200
        authenticated_client.headers["Authorization"] = f"Bearer {login.json()['tokens']['access_token']}"
        prefix = f"/galleries/{gallery_id_fixture}/photos"
        item = {"filename": "renew.jpg", "file_size": 256, "content_type": "image/jpeg", "client_upload_id": str(uuid4())}
        first = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": [item]}).json()["items"][0]
        freezer.tick(timedelta(minutes=20))
        second = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": [item]}).json()["items"][0]
        assert second["photo_id"] == first["photo_id"]
        assert parse_qs(urlsplit(second["presigned_data"]["url"]).query)["X-Amz-Expires"] == ["900"]
        freezer.tick(timedelta(minutes=11))
        assert cleanup_orphaned_uploads_task()["deleted_count"] == 0
        freezer.tick(timedelta(minutes=20))
        assert cleanup_orphaned_uploads_task()["deleted_count"] == 1
        expired = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": [item]}).json()["items"][0]
        assert not expired["success"] and expired["error"] and expired["presigned_data"] is None
        with Session(engine) as session:
            assert session.query(User).one().storage_reserved == 0
