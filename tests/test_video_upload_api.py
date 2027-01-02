"""Tests for video upload API endpoints: batch-presigned, multipart complete/abort, batch-confirm rejection."""

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
import requests
from botocore.exceptions import ClientError
from fastapi.testclient import TestClient
from httpx2 import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker

from viewport.models.db import get_db
from viewport.repositories import multipart_repository
from viewport.repositories.multipart_repository import VIDEO_PART_SIZE
from viewport.s3_utils import get_s3_client as get_sync_s3_client
from viewport.s3_utils import get_s3_settings

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _video_file(filename: str = "sample.mp4", file_size: int = 50 * 1024 * 1024) -> dict:
    return {
        "filename": filename,
        "file_size": file_size,
        "content_type": "video/mp4",
    }


def _image_file(filename: str = "photo.jpg", file_size: int = 1024 * 1024) -> dict:
    return {
        "filename": filename,
        "file_size": file_size,
        "content_type": "image/jpeg",
    }


def _storage_snapshot(sync_engine, email: str) -> tuple[int, int]:
    with sync_engine.connect() as connection:
        row = connection.execute(
            text("SELECT storage_used, storage_reserved FROM users WHERE email = :email"),
            {"email": email},
        ).one()
    return int(row.storage_used), int(row.storage_reserved)


def _make_mock_s3_client(
    upload_id: str = "mock-upload-id",
    part_urls: list[str] | None = None,
    presigned_put: dict | None = None,
) -> MagicMock:
    """Create a mock AsyncS3Client with sensible defaults for video + image presigned ops."""
    mock = MagicMock()

    mock.create_multipart_upload = AsyncMock(return_value=upload_id)
    if part_urls is None:
        part_urls = [f"https://s3.example.com/part/{i}" for i in range(4)]
    mock.generate_presigned_upload_parts = AsyncMock(return_value=part_urls)

    if presigned_put is None:
        presigned_put = {"url": "https://s3.example.com/put/photo.jpg", "headers": {}}
    mock.generate_presigned_put = MagicMock(return_value=presigned_put)

    mock.complete_multipart_upload = AsyncMock()
    mock.head_object = AsyncMock()
    mock.abort_multipart_upload = AsyncMock()

    # Photo/gallery response building methods (async)
    mock.generate_presigned_url = AsyncMock(return_value="https://s3.example.com/dl/thumb.jpg")
    mock.generate_presigned_urls_batch = AsyncMock(return_value={"key": "https://s3.example.com/dl/key.jpg"})
    mock.generate_presigned_urls_batch_for_dispositions = AsyncMock(return_value={"key": "https://s3.example.com/dl/orig.jpg"})
    mock.generate_presigned_url_async = AsyncMock(return_value="https://s3.example.com/dl/async.jpg")

    return mock


# ---------------------------------------------------------------------------
# Fixture: gallery with mock S3
# ---------------------------------------------------------------------------


@pytest.fixture(scope="function")
def video_gallery(authenticated_client: TestClient) -> tuple[str, MagicMock]:
    """Create a gallery with mock S3 override active. Returns (gallery_id, mock_s3)."""
    from viewport.dependencies import get_s3_client

    mock_s3 = _make_mock_s3_client()

    async def _override():
        yield mock_s3

    authenticated_client.app.dependency_overrides[get_s3_client] = _override

    try:
        resp = authenticated_client.post("/galleries", json={})
        assert resp.status_code == 201, resp.text
        yield resp.json()["id"], mock_s3
    finally:
        authenticated_client.app.dependency_overrides.pop(get_s3_client, None)


# ---------------------------------------------------------------------------
# batch-presigned tests
# ---------------------------------------------------------------------------


class TestBatchPresignedVideo:
    def test_over_quota_batch_never_starts_multipart(self, authenticated_client: TestClient, video_gallery, sync_engine, test_user_data):
        gallery_id, s3 = video_gallery
        with sync_engine.begin() as conn:
            conn.execute(text("UPDATE users SET storage_quota = 1024 WHERE email = :email"), {"email": test_user_data["email"]})

        response = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json={"files": [_video_file(file_size=1025)]})

        assert response.status_code == 507
        s3.create_multipart_upload.assert_not_awaited()

    def test_quota_changed_during_presign_aborts_all_uploads(self, authenticated_client: TestClient, video_gallery, sync_engine, test_user_data):
        gallery_id, s3 = video_gallery
        email = test_user_data["email"]
        s3.create_multipart_upload.side_effect = ["first", "second"]

        def change_quota(**kwargs):
            # A concurrent quota edit can acquire the row, and never sees a
            # committed reservation without corresponding pending photos.
            with sync_engine.begin() as conn:
                reserved = conn.scalar(text("SELECT storage_reserved FROM users WHERE email = :email FOR UPDATE NOWAIT"), {"email": email})
                assert reserved == 0
                conn.execute(text("UPDATE users SET storage_quota = 1024 WHERE email = :email"), {"email": email})
            return ["https://s3.example.com/part/1"]

        s3.generate_presigned_upload_parts.side_effect = change_quota
        files = [_video_file("one.mp4", 1024), _video_file("two.mp4", 1024)]
        response = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json={"files": files})

        assert response.status_code == 507, response.text
        assert [call.args[1] for call in s3.abort_multipart_upload.await_args_list] == ["first", "second"]
        assert _storage_snapshot(sync_engine, email) == (0, 0)
        with sync_engine.connect() as conn:
            assert conn.scalar(text("SELECT count(*) FROM photos WHERE gallery_id = :gallery"), {"gallery": gallery_id}) == 0

    def test_partial_presign_reserves_only_successes(self, authenticated_client: TestClient, video_gallery, sync_engine, test_user_data):
        gallery_id, s3 = video_gallery
        s3.generate_presigned_upload_parts.side_effect = RuntimeError("presign failed")
        files = [_video_file(file_size=2048), _image_file(file_size=1024)]
        response = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json={"files": files})

        assert response.status_code == 200, response.text
        assert [item["success"] for item in response.json()["items"]] == [False, True]
        s3.abort_multipart_upload.assert_awaited_once()
        assert _storage_snapshot(sync_engine, test_user_data["email"]) == (0, 1024)

    def test_insert_failure_rolls_back_reservation_and_aborts_upload(self, authenticated_client: TestClient, video_gallery, sync_engine, test_user_data):
        gallery_id, s3 = video_gallery
        email = test_user_data["email"]

        async def fail_insert(photos):
            assert _storage_snapshot(sync_engine, email) == (0, 0)
            raise RuntimeError("insert failed")

        with patch("viewport.repositories.gallery_repository.GalleryRepository.create_photos_batch", side_effect=fail_insert), pytest.raises(RuntimeError, match="insert failed"):
            authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json={"files": [_video_file()]})

        s3.abort_multipart_upload.assert_awaited_once()
        assert _storage_snapshot(sync_engine, email) == (0, 0)

    def test_returns_multipart_for_video(self, authenticated_client: TestClient, video_gallery: tuple[str, MagicMock]):
        """Posting a video returns upload_mode='multipart' with upload_id, part_size, and presigned_urls."""
        gallery_id, mock_s3 = video_gallery
        mock_s3.create_multipart_upload.return_value = "vid-up-1"
        mock_s3.generate_presigned_upload_parts = AsyncMock(return_value=["http://s3.example.com/part/1", "http://s3.example.com/part/2"])

        payload = {"files": [_video_file("clip.mp4", 32 * 1024 * 1024)]}
        resp = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json=payload)
        assert resp.status_code == 200, resp.text
        data = resp.json()
        items = data["items"]
        assert len(items) == 1
        item = items[0]
        assert item["success"] is True
        assert item["upload_mode"] == "multipart"
        assert item["upload_id"] == "vid-up-1"
        assert item["part_size"] == 16 * 1024 * 1024  # 16 MiB
        assert len(item["presigned_urls"]) == 2
        assert item["photo_id"] is not None

    def test_rejects_video_over_1500mb(self, authenticated_client: TestClient, video_gallery: tuple[str, MagicMock]):
        """Video > 1500 MiB returns success=False with size error."""
        gallery_id, _ = video_gallery

        payload = {"files": [_video_file("huge.mp4", 1501 * 1024 * 1024)]}
        resp = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json=payload)
        assert resp.status_code == 200, resp.text
        items = resp.json()["items"]
        assert len(items) == 1
        assert items[0]["success"] is False
        assert "exceeds" in items[0]["error"]

    @pytest.mark.parametrize("video_first", [False, True])
    @pytest.mark.parametrize("action", ["complete", "abort"])
    def test_mixed_image_and_video(self, authenticated_client: TestClient, video_gallery: tuple[str, MagicMock], video_first: bool, action: str):
        """Image goes single, video goes multipart in the same batch."""
        gallery_id, mock_s3 = video_gallery
        mock_s3.create_multipart_upload.return_value = "mix-upload"
        mock_s3.generate_presigned_upload_parts = AsyncMock(return_value=["http://s3.example.com/part/1"])
        payload = {
            "files": [
                {**_image_file("still.jpg", 2 * 1024 * 1024), "client_upload_id": str(uuid4())},
                _video_file("move.mp4", 16 * 1024 * 1024),
            ]
        }
        if video_first:
            payload["files"].reverse()
        resp = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json=payload)
        assert resp.status_code == 200, resp.text
        items = resp.json()["items"]
        assert len(items) == 2

        img = next(item for item in items if item["upload_mode"] == "single")
        assert img["success"] is True
        assert img["upload_mode"] == "single"
        assert img["presigned_data"] is not None

        vid = next(item for item in items if item["upload_mode"] == "multipart")
        assert vid["success"] is True
        assert vid["upload_mode"] == "multipart"
        assert vid["upload_id"] == "mix-upload"
        assert len(vid["presigned_urls"]) == 1

        # Exercise a new request so validation reads the persisted upload ID.
        body = {"upload_id": vid["upload_id"]}
        if action == "complete":
            mock_s3.head_object.return_value = {"ContentLength": vid["file_size"]}
            body["parts"] = [{"part_number": 1, "etag": "test-etag"}]
        response = authenticated_client.post(f"/galleries/{gallery_id}/photos/{vid['photo_id']}/multipart/{action}", json=body)
        assert response.status_code == 200, response.text
        if action == "complete":
            mock_s3.complete_multipart_upload.assert_awaited_once()
        else:
            mock_s3.abort_multipart_upload.assert_awaited_once()


# ---------------------------------------------------------------------------
# multipart/complete tests
# ---------------------------------------------------------------------------


class TestMultipartComplete:
    def test_requires_owner_unauthenticated(self, client: TestClient, video_gallery: tuple[str, MagicMock]):
        """Unauthenticated request returns 401."""
        gallery_id, _ = video_gallery
        pid = str(uuid4())

        # video_gallery fixture used authenticated_client which sets the
        # Authorization header on the shared client — strip it for this test.
        saved_auth = client.headers.pop("Authorization", None)
        try:
            resp = client.post(
                f"/galleries/{gallery_id}/photos/{pid}/multipart/complete",
                json={"upload_id": "x", "parts": []},
            )
            assert resp.status_code == 401, resp.text
        finally:
            if saved_auth is not None:
                client.headers["Authorization"] = saved_auth

    def test_requires_owner_foreign_gallery(self, authenticated_client: TestClient):
        """A gallery owned by another user returns 404."""
        pid = str(uuid4())
        other_gallery = str(uuid4())
        resp = authenticated_client.post(
            f"/galleries/{other_gallery}/photos/{pid}/multipart/complete",
            json={"upload_id": "x", "parts": []},
        )
        assert resp.status_code == 404

    def test_valid_finalizes_and_records_dispatch(self, authenticated_client: TestClient, video_gallery: tuple[str, MagicMock], sync_engine, test_user_data: dict[str, str]):
        """Complete with valid ETags -> photo PROCESSING, multipart_upload_id NULL, quota finalized."""
        gallery_id, mock_s3 = video_gallery

        mock_s3.create_multipart_upload.return_value = "complete-up"
        mock_s3.generate_presigned_upload_parts = AsyncMock(return_value=["http://s3.example.com/p1", "http://s3.example.com/p2"])

        # Create the photo via batch-presigned (video)
        file_size = 32 * 1024 * 1024
        mock_s3.head_object.return_value = {"ContentLength": file_size}
        initial_used, initial_reserved = _storage_snapshot(sync_engine, test_user_data["email"])
        payload = {"files": [_video_file("final.mp4", file_size)]}
        resp = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json=payload)
        assert resp.status_code == 200, resp.text
        assert _storage_snapshot(sync_engine, test_user_data["email"]) == (initial_used, initial_reserved + file_size)
        item = resp.json()["items"][0]
        photo_id = item["photo_id"]
        upload_id = item["upload_id"]

        complete_resp = authenticated_client.post(
            f"/galleries/{gallery_id}/photos/{photo_id}/multipart/complete",
            json={"upload_id": upload_id, "parts": [{"ETag": '"etag1"', "PartNumber": 1}, {"ETag": '"etag2"', "PartNumber": 2}]},
        )
        assert complete_resp.status_code == 200, complete_resp.text
        assert complete_resp.json()["confirmed_count"] == 1
        mock_s3.complete_multipart_upload.assert_awaited_once()
        mock_s3.head_object.assert_awaited_once_with(mock_s3.complete_multipart_upload.await_args.args[0])
        with sync_engine.connect() as conn:
            row = conn.execute(text("SELECT upload_dispatch_at, multipart_upload_id FROM photos WHERE id = :id"), {"id": photo_id}).one()
            assert row.upload_dispatch_at is not None and row.multipart_upload_id is None

        assert _storage_snapshot(sync_engine, test_user_data["email"]) == (initial_used + file_size, initial_reserved)

        # Verify photo record is PROCESSING
        detail_resp = authenticated_client.get(f"/galleries/{gallery_id}")
        assert detail_resp.status_code == 200
        photos = detail_resp.json()["photos"]
        match = [p for p in photos if p["id"] == photo_id]
        assert len(match) == 1
        assert match[0]["status"] == "processing"

    def test_completed_upload_is_replayable_without_repeating_storage_complete(self, authenticated_client: TestClient, video_gallery: tuple[str, MagicMock]):
        gallery_id, mock_s3 = video_gallery
        response = authenticated_client.post(
            f"/galleries/{gallery_id}/photos/batch-presigned",
            json={"files": [_video_file("retry.mp4", 16 * 1024 * 1024)]},
        )
        item = response.json()["items"][0]
        mock_s3.head_object.return_value = {"ContentLength": item["file_size"]}
        complete_url = f"/galleries/{gallery_id}/photos/{item['photo_id']}/multipart/complete"
        body = {"upload_id": item["upload_id"], "parts": [{"ETag": '"etag"', "PartNumber": 1}]}

        for _ in range(2):
            complete = authenticated_client.post(complete_url, json=body)
            assert complete.status_code == 200, complete.text
        mock_s3.complete_multipart_upload.assert_awaited_once()
        mock_s3.head_object.assert_awaited_once()
        detail = authenticated_client.get(f"/galleries/{gallery_id}")
        assert next(photo for photo in detail.json()["photos"] if photo["id"] == item["photo_id"])["status"] == "processing"

    def test_replay_adopts_object_completed_before_database_update(self, authenticated_client: TestClient, video_gallery, sync_engine, test_user_data):
        gallery_id, s3 = video_gallery
        size = 1024
        pending = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json={"files": [_video_file(file_size=size)]}).json()["items"][0]
        s3.complete_multipart_upload.side_effect = ClientError({"Error": {"Code": "NoSuchUpload"}}, "CompleteMultipartUpload")
        s3.head_object = AsyncMock(return_value={"ContentLength": size})
        endpoint = f"/galleries/{gallery_id}/photos/{pending['photo_id']}/multipart/complete"
        completed = authenticated_client.post(endpoint, json={"upload_id": pending["upload_id"], "parts": [{"ETag": '"etag"', "PartNumber": 1}]})
        assert completed.status_code == 200
        s3.head_object.assert_awaited_once()
        assert _storage_snapshot(sync_engine, test_user_data["email"]) == (size, 0)

    def test_invalid_etag_returns_502_and_photo_stays_pending(
        self,
        authenticated_client: TestClient,
        video_gallery: tuple[str, MagicMock],
        sync_engine,
        test_user_data: dict[str, str],
    ):
        """When S3.complete_multipart_upload raises, return 502; photo remains PENDING."""
        gallery_id, mock_s3 = video_gallery

        mock_s3.complete_multipart_upload = AsyncMock(side_effect=Exception("ETag mismatch"))
        mock_s3.head_object.side_effect = AssertionError("An ETag rejection is not a completed transfer")
        mock_s3.create_multipart_upload.return_value = "bad-etag-up"
        mock_s3.generate_presigned_upload_parts = AsyncMock(return_value=["http://s3.example.com/p1"])
        # Create photo
        payload = {"files": [_video_file("bad.mp4", 16 * 1024 * 1024)]}
        resp = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json=payload)
        item = resp.json()["items"][0]
        photo_id = item["photo_id"]
        upload_id = item["upload_id"]
        storage_after_reservation = _storage_snapshot(sync_engine, test_user_data["email"])

        # Complete with bad ETag
        complete_resp = authenticated_client.post(
            f"/galleries/{gallery_id}/photos/{photo_id}/multipart/complete",
            json={
                "upload_id": upload_id,
                "parts": [{"ETag": '"bad"', "PartNumber": 1}],
            },
        )
        assert complete_resp.status_code == 502, complete_resp.json()
        assert "Failed to complete multipart upload" in complete_resp.json()["detail"]
        assert _storage_snapshot(sync_engine, test_user_data["email"]) == storage_after_reservation

        # Photo still in pending state
        detail_resp = authenticated_client.get(f"/galleries/{gallery_id}")
        photos = detail_resp.json()["photos"]
        match = [p for p in photos if p["id"] == photo_id]
        assert len(match) == 1
        assert match[0]["status"] == "pending"


# ---------------------------------------------------------------------------
# multipart/abort tests
# ---------------------------------------------------------------------------


class TestMultipartAbort:
    def test_releases_quota_and_deletes_photo(self, authenticated_client: TestClient, video_gallery: tuple[str, MagicMock], sync_engine, test_user_data: dict[str, str]):
        """Abort deletes the photo record and releases reserved storage."""
        gallery_id, mock_s3 = video_gallery

        mock_s3.create_multipart_upload.return_value = "abort-up"
        mock_s3.generate_presigned_upload_parts = AsyncMock(return_value=["http://s3.example.com/p1"])

        # Create photo (16 MB → 1 part)
        file_size = 16 * 1024 * 1024
        initial_storage = _storage_snapshot(sync_engine, test_user_data["email"])
        payload = {"files": [_video_file("forget.mp4", file_size)]}
        resp = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json=payload)
        assert resp.status_code == 200, resp.text
        item = resp.json()["items"][0]
        photo_id = item["photo_id"]
        upload_id = item["upload_id"]
        assert _storage_snapshot(sync_engine, test_user_data["email"]) == (initial_storage[0], initial_storage[1] + file_size)

        # Abort
        abort_resp = authenticated_client.post(
            f"/galleries/{gallery_id}/photos/{photo_id}/multipart/abort",
            json={"upload_id": upload_id},
        )
        assert abort_resp.status_code == 200, abort_resp.json()
        mock_s3.abort_multipart_upload.assert_awaited_once()
        assert _storage_snapshot(sync_engine, test_user_data["email"]) == initial_storage

        # Photo is gone
        detail_resp = authenticated_client.get(f"/galleries/{gallery_id}")
        photos = detail_resp.json()["photos"]
        assert not any(p["id"] == photo_id for p in photos)

    def test_mismatched_upload_id_returns_400(self, authenticated_client: TestClient, video_gallery: tuple[str, MagicMock]):
        """Abort with wrong upload_id returns 400 Upload ID mismatch."""
        gallery_id, mock_s3 = video_gallery

        mock_s3.generate_presigned_upload_parts = AsyncMock(return_value=["http://s3.example.com/p1"])

        payload = {"files": [_video_file("keep.mp4", 16 * 1024 * 1024)]}
        resp = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json=payload)
        assert resp.status_code == 200, resp.text
        item = resp.json()["items"][0]
        photo_id = item["photo_id"]

        abort_resp = authenticated_client.post(
            f"/galleries/{gallery_id}/photos/{photo_id}/multipart/abort",
            json={"upload_id": "wrong-upload-id"},
        )
        assert abort_resp.status_code == 400
        assert "Upload ID mismatch" in abort_resp.json()["detail"]


# ---------------------------------------------------------------------------
# batch-confirm rejection of videos
# ---------------------------------------------------------------------------


class TestBatchConfirmRejectsVideos:
    def test_rejects_videos(self, authenticated_client: TestClient, video_gallery: tuple[str, MagicMock]):
        """Confirming a video via batch-confirm marks it FAILED and returns failed_count=1."""
        gallery_id, mock_s3 = video_gallery

        mock_s3.generate_presigned_upload_parts = AsyncMock(return_value=["http://s3.example.com/p1", "http://s3.example.com/p2"])

        # Create a video photo
        payload = {"files": [_video_file("nope.mp4", 32 * 1024 * 1024)]}
        resp = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json=payload)
        assert resp.status_code == 200, resp.text
        item = resp.json()["items"][0]
        photo_id = item["photo_id"]

        # Try to confirm via batch-confirm
        confirm_resp = authenticated_client.post(
            f"/galleries/{gallery_id}/photos/batch-confirm",
            json={"items": [{"photo_id": photo_id, "success": True}]},
        )
        assert confirm_resp.status_code == 200, confirm_resp.json()
        data = confirm_resp.json()
        assert data["confirmed_count"] == 0
        assert data["failed_count"] == 1

        # Video now has FAILED status
        detail_resp = authenticated_client.get(f"/galleries/{gallery_id}")
        photos = detail_resp.json()["photos"]
        match = [p for p in photos if p["id"] == photo_id]
        assert len(match) == 1
        assert match[0]["status"] == "failed"


def _multipart_video(client, gallery_id):
    prefix = f"/galleries/{gallery_id}/photos"
    response = client.post(f"{prefix}/batch-presigned", json={"files": [_video_file(file_size=1024)]})
    item = response.json()["items"][0]
    assert item["success"], response.text
    return f"{prefix}/{item['photo_id']}/multipart", item


@pytest.mark.requires_s3
def test_storage_accepts_prefix_of_video_but_api_refuses_to_bill_it(authenticated_client, gallery_id_fixture, sync_engine, test_user_data):
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    size = VIDEO_PART_SIZE + 1
    response = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": [_video_file(file_size=size)]})
    item = response.json()["items"][0]
    assert item["success"], response.text
    first = requests.put(item["presigned_urls"][0], data=b"a" * VIDEO_PART_SIZE, timeout=10)
    first.raise_for_status()
    parts = [{"ETag": first.headers["ETag"], "PartNumber": 1}]
    base = f"{prefix}/{item['photo_id']}/multipart"
    result = authenticated_client.post(f"{base}/complete", json={"upload_id": item["upload_id"], "parts": parts})
    assert result.status_code == 410, result.text
    assert _storage_snapshot(sync_engine, test_user_data["email"]) == (0, 0)
    with sync_engine.connect() as conn:
        key = conn.scalar(text("SELECT object_key FROM multipart_cleanup WHERE upload_id = :upload_id"), {"upload_id": item["upload_id"]})
    storage = get_sync_s3_client()
    bucket = get_s3_settings().bucket
    assert storage.head_object(Bucket=bucket, Key=key)["ContentLength"] == VIDEO_PART_SIZE
    multipart_repository.drain_multipart_cleanup()
    with pytest.raises(ClientError) as deleted:
        storage.head_object(Bucket=bucket, Key=key)
    assert deleted.value.response["ResponseMetadata"]["HTTPStatusCode"] == 404
    with sync_engine.connect() as conn:
        assert conn.scalar(text("SELECT count(*) FROM multipart_cleanup WHERE object_key = :key"), {"key": key}) == 0


@pytest.mark.parametrize("actual_size", [1024, 32 * 1024 * 1024 + 1, None])
def test_first_complete_rejects_incomplete_or_missing_object(authenticated_client, video_gallery, sync_engine, test_user_data, actual_size):
    gallery_id, s3 = video_gallery
    size = 32 * 1024 * 1024
    prefix = f"/galleries/{gallery_id}/photos"
    item = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": [_video_file(file_size=size)]}).json()["items"][0]
    base = f"{prefix}/{item['photo_id']}/multipart"
    if actual_size is None:
        s3.head_object.side_effect = ClientError({"Error": {"Code": "404"}}, "HeadObject")
    else:
        s3.head_object.return_value = {"ContentLength": actual_size}
    # The caller omitted part 2, but the storage service accepted part 1.
    body = {"upload_id": item["upload_id"], "parts": [{"ETag": "first", "PartNumber": 1}]}
    with patch("viewport.api.photo.dispatch_accepted_uploads", new_callable=AsyncMock) as dispatch:
        result = authenticated_client.post(f"{base}/complete", json=body)
        assert result.status_code == 410, result.text
        assert authenticated_client.post(f"{base}/complete", json=body).status_code == 410
        dispatch.assert_not_awaited()
    s3.complete_multipart_upload.assert_awaited_once()
    assert authenticated_client.get(f"{base}/status").json() == {"status": "failed"}
    assert _storage_snapshot(sync_engine, test_user_data["email"]) == (0, 0)
    with sync_engine.connect() as conn:
        row = conn.execute(text("SELECT object_key, upload_dispatch_at FROM photos WHERE id = :id"), {"id": item["photo_id"]}).one()
        assert row.upload_dispatch_at is None
        assert conn.execute(text("SELECT object_key, upload_id FROM multipart_cleanup")).one() == (row.object_key, item["upload_id"])
    s3.head_object.assert_awaited_once_with(row.object_key)


@pytest.mark.parametrize("failure", [ClientError({"Error": {"Code": "SlowDown"}}, "HeadObject"), TimeoutError()])
def test_head_outage_after_successful_complete_preserves_reservation_until_replay(authenticated_client, video_gallery, sync_engine, test_user_data, failure):
    gallery_id, s3 = video_gallery
    base, item = _multipart_video(authenticated_client, gallery_id)
    size = item["file_size"]
    body = {"upload_id": item["upload_id"], "parts": [{"ETag": "part", "PartNumber": 1}]}
    s3.complete_multipart_upload.side_effect = [None, ClientError({"Error": {"Code": "NoSuchUpload"}}, "CompleteMultipartUpload")]
    s3.head_object.side_effect = [failure, {"ContentLength": size}]
    with patch("viewport.api.photo.dispatch_accepted_uploads", new_callable=AsyncMock) as dispatch:
        first = authenticated_client.post(f"{base}/complete", json=body)
        assert first.status_code == 502, first.text
        dispatch.assert_not_awaited()
        assert authenticated_client.get(f"{base}/status").json() == {"status": "pending"}
        assert _storage_snapshot(sync_engine, test_user_data["email"]) == (0, size)
        with sync_engine.connect() as conn:
            assert conn.scalar(text("SELECT count(*) FROM multipart_cleanup")) == 0
            assert conn.scalar(text("SELECT upload_dispatch_at FROM photos WHERE id = :id"), {"id": item["photo_id"]}) is None
        replay = authenticated_client.post(f"{base}/complete", json=body)
        assert replay.status_code == 200, replay.text
        dispatch.assert_awaited_once()
    assert s3.head_object.await_count == 2
    assert _storage_snapshot(sync_engine, test_user_data["email"]) == (size, 0)


def test_multipart_resume_renews_same_reservation_and_replays_acceptance(authenticated_client, video_gallery, sync_engine, test_user_data):
    gallery_id, s3 = video_gallery
    base, item = _multipart_video(authenticated_client, gallery_id)
    with sync_engine.begin() as conn:
        conn.execute(text("UPDATE photos SET upload_expires_at = now() - interval '1 hour' WHERE id = :id"), {"id": item["photo_id"]})
    s3.generate_presigned_upload_parts.return_value = ["https://s3.example.com/renewed"]
    request = {"upload_id": item["upload_id"]}
    assert authenticated_client.get(f"{base}/status").json() == {"status": "pending"}
    assert authenticated_client.post(f"{base}/resume", json={"upload_id": "other"}).status_code == 400
    renewed = authenticated_client.post(f"{base}/resume", json=request).json()
    assert renewed["photo_id"] == item["photo_id"] and renewed["upload_id"] == item["upload_id"]
    assert renewed["presigned_urls"] == ["https://s3.example.com/renewed"] and renewed["expires_in"] > 0
    assert _storage_snapshot(sync_engine, test_user_data["email"]) == (0, 1024)
    with sync_engine.connect() as conn:
        assert conn.scalar(text("SELECT upload_expires_at > now() + interval '1 hour' FROM photos WHERE id = :id"), {"id": item["photo_id"]})
    s3.create_multipart_upload.assert_awaited_once()
    s3.head_object.return_value = {"ContentLength": item["file_size"]}
    assert authenticated_client.post(f"{base}/complete", json={**request, "parts": [{"ETag": "tag", "PartNumber": 1}]}).status_code == 200
    assert authenticated_client.get(f"{base}/status").json() == {"status": "accepted"}
    accepted = authenticated_client.post(f"{base}/resume", json=request).json()
    assert accepted["accepted"] and accepted["presigned_urls"] is None
    assert _storage_snapshot(sync_engine, test_user_data["email"]) == (1024, 0)


@pytest.mark.parametrize("operation", ["complete", "abort", "head"])
async def test_multipart_operation_excludes_competing_requests_without_holding_connection(
    authenticated_client,
    video_gallery,
    app_client,
    auth_token,
    async_engine,
    sync_engine,
    monkeypatch,
    operation,
):
    gallery_id, s3 = video_gallery
    base, item = _multipart_video(authenticated_client, gallery_id)
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)

    async def session_override():
        async with sessions() as session:
            yield session

    monkeypatch.setitem(app_client.app.dependency_overrides, get_db, session_override)
    started, release = asyncio.Event(), asyncio.Event()

    async def stalled(*args):
        started.set()
        await release.wait()
        return {"ContentLength": item["file_size"]}

    s3.head_object.return_value = {"ContentLength": item["file_size"]}
    if operation == "head":
        s3.head_object.side_effect = stalled
        operation = "complete"
    else:
        getattr(s3, f"{operation}_multipart_upload").side_effect = stalled
    body = {"upload_id": item["upload_id"], "parts": [{"ETag": "tag", "PartNumber": 1}]}
    async with AsyncClient(transport=ASGITransport(app=app_client.app), base_url="http://testserver", headers={"Authorization": f"Bearer {auth_token}"}) as client:
        first = asyncio.create_task(client.post(f"{base}/{operation}", json=body))
        try:
            await asyncio.wait_for(started.wait(), 3)
            assert async_engine.sync_engine.pool.checkedout() == 0
            with sync_engine.begin() as conn:
                conn.execute(text("SELECT id FROM galleries WHERE id = :id FOR UPDATE NOWAIT"), {"id": gallery_id})
                conn.execute(text("SELECT id FROM photos WHERE id = :id FOR UPDATE NOWAIT"), {"id": item["photo_id"]})
            assert (await client.get(f"{base}/status")).json()["status"] == ("completing" if operation == "complete" else "aborting")
            for endpoint in ("complete", "abort", "resume"):
                response = await asyncio.wait_for(client.post(f"{base}/{endpoint}", json=body), 3)
                assert response.status_code == 409, response.text
            confirm = await client.post(f"/galleries/{gallery_id}/photos/batch-confirm", json={"items": [{"photo_id": item["photo_id"]}]})
            assert confirm.json()["items"][0]["error"] == "multipart_required"
        finally:
            release.set()
            result = await first
        assert result.status_code == 200, result.text
        assert s3.complete_multipart_upload.await_count + s3.abort_multipart_upload.await_count == 1


async def test_expired_completion_cannot_charge_after_successful_abort(authenticated_client, video_gallery, app_client, auth_token, async_engine, sync_engine, monkeypatch, test_user_data):
    gallery_id, s3 = video_gallery
    base, item = _multipart_video(authenticated_client, gallery_id)
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)

    async def request_session():
        async with sessions() as session:
            yield session

    monkeypatch.setitem(app_client.app.dependency_overrides, get_db, request_session)
    started, release = asyncio.Event(), asyncio.Event()

    async def stale(*args):
        started.set()
        await release.wait()

    s3.complete_multipart_upload.side_effect = stale
    body = {"upload_id": item["upload_id"], "parts": [{"ETag": "tag", "PartNumber": 1}]}
    async with AsyncClient(transport=ASGITransport(app=app_client.app), base_url="http://testserver", headers={"Authorization": f"Bearer {auth_token}"}) as client:
        first = asyncio.create_task(client.post(f"{base}/complete", json=body))
        try:
            await asyncio.wait_for(started.wait(), 3)
            with sync_engine.begin() as conn:
                conn.execute(text("UPDATE photos SET multipart_operation_until = now() - interval '1 minute' WHERE id = :id"), {"id": item["photo_id"]})
            assert (await client.post(f"{base}/abort", json=body)).status_code == 200
        finally:
            release.set()
            stale_result = await first
        assert stale_result.status_code == 404
        assert (await client.get(f"{base}/status")).status_code == 404
    assert _storage_snapshot(sync_engine, test_user_data["email"]) == (0, 0)


def test_multipart_cleanup_survives_sign_and_abort_failure(authenticated_client, video_gallery, sync_engine, monkeypatch):
    gallery_id, s3 = video_gallery
    s3.generate_presigned_upload_parts.side_effect = RuntimeError("cannot sign")
    s3.abort_multipart_upload.side_effect = RuntimeError("cannot abort")
    response = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json={"files": [_video_file()]})
    assert not response.json()["items"][0]["success"]
    key, upload_id = s3.abort_multipart_upload.await_args.args
    storage = MagicMock()
    storage.abort_multipart_upload.side_effect = [RuntimeError("retry"), None]
    monkeypatch.setattr(multipart_repository, "get_s3_client", lambda: storage)
    for _ in range(2):
        with sync_engine.begin() as conn:
            assert conn.execute(text("UPDATE multipart_cleanup SET due_at = now() - interval '1 minute' RETURNING object_key, upload_id")).one() == (key, upload_id)
        multipart_repository.drain_multipart_cleanup()
    with sync_engine.begin() as conn:
        assert conn.scalar(text("SELECT count(*) FROM multipart_cleanup")) == 0
    assert storage.abort_multipart_upload.call_args.kwargs["UploadId"] == upload_id
    assert storage.delete_object.call_args.kwargs["Key"] == key


@pytest.mark.parametrize("reason", ["wrong_size", "batch_confirm"])
def test_multipart_cleanup_outlives_rejected_photo(authenticated_client, video_gallery, sync_engine, test_user_data, reason):
    gallery_id, s3 = video_gallery
    base, item = _multipart_video(authenticated_client, gallery_id)
    if reason == "wrong_size":
        s3.abort_multipart_upload.side_effect = ClientError({"Error": {"Code": "NoSuchUpload"}}, "AbortMultipartUpload")
        s3.head_object = AsyncMock(return_value={"ContentLength": 1025})
        assert authenticated_client.post(f"{base}/abort", json={"upload_id": item["upload_id"]}).status_code == 410
    else:
        response = authenticated_client.post(f"/galleries/{gallery_id}/photos/batch-confirm", json={"items": [{"photo_id": item["photo_id"]}]})
        assert response.json()["failed_count"] == 1
    assert authenticated_client.get(f"{base}/status").json()["status"] == "failed"
    with sync_engine.begin() as conn:
        key = conn.scalar(text("DELETE FROM photos WHERE id = :id RETURNING object_key"), {"id": item["photo_id"]})
        assert conn.execute(text("SELECT object_key, upload_id FROM multipart_cleanup")).one() == (key, item["upload_id"])
    assert _storage_snapshot(sync_engine, test_user_data["email"]) == (0, 0)
