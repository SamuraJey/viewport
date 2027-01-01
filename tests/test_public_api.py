import asyncio
import io
import zipfile
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from botocore.exceptions import ClientError
from fastapi import HTTPException, Request, Response
from fastapi.testclient import TestClient
from redis.asyncio import Redis

from tests.helpers import upload_photo_via_presigned
from tests.zip_helpers import mock_zip_s3
from viewport.api.public import (
    PROJECT_VIEW_PENDING_PREFIX,
    PROJECT_VIEW_PENDING_SECONDS,
    PROJECT_VIEW_WINDOW_SECONDS,
    _build_public_gallery_response,
    _build_public_project_response,
    _ensure_gallery_share_scope,
    _get_downloadable_public_photo,
    _record_project_view,
    _require_gallery_share_id,
    download_all_photos_zip,
    get_photos_by_sharelink,
    get_public_photos_by_ids,
    get_valid_sharelink,
)
from viewport.models.gallery import MediaType, PhotoUploadStatus
from viewport.models.sharelink import ShareScopeType
from viewport.repositories.gallery_stats import GalleryPhotoStats
from viewport.services.appearance_preview import _build_project_cover, _date_str
from viewport.services.redis_service import RedisService
from viewport.zip_http import PublicZipClient
from viewport.zip_stream import ZipPermit
from viewport.zip_utils import build_zip_fallback_name, sanitize_zip_entry_name

pytestmark = pytest.mark.requires_s3


def _upload_photo(client: TestClient, gallery_id: str, content: bytes, filename: str = "photo.jpg") -> str:
    return upload_photo_via_presigned(client, gallery_id, content, filename)


@pytest.mark.asyncio
@pytest.mark.parametrize("first_write_fails", [False, True])
async def test_concurrent_project_view_waits_for_pending_write(valkey_container, monkeypatch, first_write_fails):
    share_id = uuid4()
    request = Request({"type": "http", "headers": []})
    repo = MagicMock()
    repo.build_visitor_hash.return_value = "visitor"
    write_started = asyncio.Event()
    finish_write = asyncio.Event()
    pending_seen = asyncio.Event()

    async def write_view(*args, **kwargs):
        if repo.record_view.await_count == 1:
            write_started.set()
            await finish_write.wait()
            if first_write_fails:
                raise RuntimeError("View write failed")

    repo.record_view = AsyncMock(side_effect=write_view)
    async with Redis.from_url(valkey_container, decode_responses=True) as client:
        redis = RedisService(client, None)
        get = redis.get

        async def observe_pending(key):
            value = await get(key)
            if value is not None and value.startswith(PROJECT_VIEW_PENDING_PREFIX):
                pending_seen.set()
            return value

        monkeypatch.setattr(redis, "get", observe_pending)
        first = asyncio.create_task(_record_project_view(repo, redis, share_id, request))
        await asyncio.wait_for(write_started.wait(), timeout=5)
        key = f"project-view-window:{share_id}:visitor"
        assert 0 < await client.pttl(key) <= PROJECT_VIEW_PENDING_SECONDS * 1000
        second = asyncio.create_task(_record_project_view(repo, redis, share_id, request))
        try:
            await asyncio.wait_for(pending_seen.wait(), timeout=5)
            assert not second.done()
            assert repo.record_view.await_count == 1
        finally:
            finish_write.set()

        results = await asyncio.wait_for(asyncio.gather(first, second, return_exceptions=True), timeout=5)
        assert results[1] is None
        if first_write_fails:
            assert isinstance(results[0], RuntimeError)
            assert repo.record_view.await_count == 2
        else:
            assert results[0] is None
            assert repo.record_view.await_count == 1
        assert await get(key) == "recorded"
        assert PROJECT_VIEW_PENDING_SECONDS * 1000 < await client.pttl(key) <= PROJECT_VIEW_WINDOW_SECONDS * 1000


@pytest.mark.asyncio
async def test_project_view_takes_over_abandoned_reservation_after_short_expiry(valkey_container, monkeypatch):
    monkeypatch.setattr("viewport.api.public.PROJECT_VIEW_PENDING_SECONDS", 1)
    share_id = uuid4()
    request = Request({"type": "http", "headers": []})
    repo = MagicMock()
    repo.build_visitor_hash.return_value = "visitor"
    repo.record_view = AsyncMock()
    key = f"project-view-window:{share_id}:visitor"

    async with Redis.from_url(valkey_container, decode_responses=True) as client:
        redis = RedisService(client, None)
        assert await redis.set_if_absent(key, f"{PROJECT_VIEW_PENDING_PREFIX}abandoned", ex=1) is True

        await asyncio.wait_for(_record_project_view(repo, redis, share_id, request), timeout=3)
        assert await redis.get(key) == "recorded"
        repo.record_view.assert_awaited_once()

        expiration = await client.pexpiretime(key)
        await _record_project_view(repo, redis, share_id, request)
        repo.record_view.assert_awaited_once()
        assert await client.pexpiretime(key) == expiration


@pytest.mark.asyncio
async def test_cancelled_project_view_releases_in_flight_reservation(valkey_container, monkeypatch):
    share_id = uuid4()
    request = Request({"type": "http", "headers": []})
    repo = MagicMock()
    repo.build_visitor_hash.return_value = "visitor"
    repo.record_view = AsyncMock()
    reservation_written = asyncio.Event()
    reply_ready = asyncio.Event()

    async with Redis.from_url(valkey_container, decode_responses=True) as client:
        redis = RedisService(client, None)
        reserve = redis.set_if_absent

        async def delay_reply(*args, **kwargs):
            result = await reserve(*args, **kwargs)
            reservation_written.set()
            await reply_ready.wait()
            return result

        monkeypatch.setattr(redis, "set_if_absent", delay_reply)
        view = asyncio.create_task(_record_project_view(repo, redis, share_id, request))
        await asyncio.wait_for(reservation_written.wait(), timeout=5)
        view.cancel()
        await asyncio.sleep(0)
        reply_ready.set()
        with pytest.raises(asyncio.CancelledError):
            await view

        repo.record_view.assert_not_awaited()
        assert await redis.get(f"project-view-window:{share_id}:visitor") is None
        await _record_project_view(repo, redis, share_id, request)
        repo.record_view.assert_awaited_once()


class TestPublicAPI:
    def test_date_str_returns_empty_string_when_all_candidates_missing(self):
        assert _date_str(None, None) == ""

    @pytest.mark.asyncio
    async def test_get_valid_sharelink_returns_404_when_missing(self):
        repo = MagicMock()
        repo.get_sharelink_for_public_access = AsyncMock(return_value=None)

        with pytest.raises(HTTPException) as exc_info:
            await get_valid_sharelink(uuid4(), request=MagicMock(headers={}), repo=repo)

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "ShareLink not found"

    @pytest.mark.asyncio
    async def test_build_project_cover_returns_none_for_missing_gallery_and_invalid_cover_keys(self):
        gallery_repo = MagicMock()
        s3_client = MagicMock()

        assert await _build_project_cover(gallery=None, gallery_repo=gallery_repo, s3_client=s3_client) is None
        gallery = SimpleNamespace(id=uuid4(), cover_photo_id=uuid4())

        gallery_repo.get_photo_by_id_and_gallery = AsyncMock(
            return_value=SimpleNamespace(object_key=None, thumbnail_object_key=None, status=PhotoUploadStatus.SUCCESSFUL, media_type=MediaType.IMAGE.value),
        )
        gallery_repo.get_photos_by_gallery_id = AsyncMock(return_value=[])

        assert await _build_project_cover(gallery=gallery, gallery_repo=gallery_repo, s3_client=s3_client) is None

    @pytest.mark.asyncio
    async def test_get_downloadable_public_photo_rejects_project_share_without_project_id(self):
        repo = MagicMock()
        sharelink = SimpleNamespace(scope_type=ShareScopeType.PROJECT.value, project_id=None)

        with pytest.raises(HTTPException) as exc_info:
            await _get_downloadable_public_photo(sharelink=sharelink, photo_id=uuid4(), repo=repo)

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "Project not found"
        repo.get_photos_by_ids_and_project.assert_not_called()

    @pytest.mark.asyncio
    async def test_get_downloadable_public_photo_returns_404_when_photo_missing(self):
        project_id = uuid4()
        photo_id = uuid4()
        repo = MagicMock()
        repo.get_photos_by_ids_and_project = AsyncMock(return_value=[])
        sharelink = SimpleNamespace(scope_type=ShareScopeType.PROJECT.value, project_id=project_id)

        with pytest.raises(HTTPException) as exc_info:
            await _get_downloadable_public_photo(sharelink=sharelink, photo_id=photo_id, repo=repo)

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "Photo not found"
        repo.get_photos_by_ids_and_project.assert_awaited_once_with(
            project_id,
            [photo_id],
            listed_only=True,
            status=PhotoUploadStatus.SUCCESSFUL,
        )

    @pytest.mark.asyncio
    async def test_build_public_gallery_response_includes_cover_metadata(self):
        share_id = uuid4()
        photo_id = uuid4()
        photo = SimpleNamespace(
            id=photo_id,
            thumbnail_object_key="thumb-key",
            object_key="full-key",
            display_name="hero.jpg",
            width=1200,
            height=800,
            media_type=MediaType.IMAGE.value,
            status=PhotoUploadStatus.SUCCESSFUL,
            playback_object_key=None,
            duration_ms=None,
            processing_error=None,
        )
        gallery = SimpleNamespace(
            id=uuid4(),
            owner_id=uuid4(),
            owner=SimpleNamespace(display_name="Jane Doe"),
            project_id=None,
            cover_photo_id=photo_id,
            name="Proof",
            shooting_date=None,
            created_at=datetime(2026, 4, 19, 12, 0, 0),
            public_sort_by="original_filename",
            public_sort_order="asc",
        )
        sharelink = SimpleNamespace(created_at=datetime(2026, 4, 19, 12, 30, 0), project=None)
        repo = MagicMock()
        repo.get_photo_stats_by_gallery = AsyncMock(return_value=GalleryPhotoStats(photo_count=1, total_size_bytes=2048))
        repo.get_photos_by_gallery_id = AsyncMock(return_value=[photo])
        repo.get_photo_by_id_and_gallery = AsyncMock(return_value=photo)
        repo.record_view = AsyncMock()
        repo.db.execute = AsyncMock(return_value=SimpleNamespace(scalar_one_or_none=lambda: photo))
        s3_client = MagicMock()
        s3_client.generate_presigned_urls_batch = AsyncMock(return_value={"thumb-key": "https://example.com/thumb"})
        s3_client.generate_presigned_urls_batch_for_dispositions = AsyncMock(return_value={"full-key": "https://example.com/full"})
        s3_client.generate_presigned_url_async = AsyncMock(return_value="https://example.com/full")
        request = SimpleNamespace(base_url="https://example.com/", client=None, headers={})
        response = Response()

        payload = await _build_public_gallery_response(
            share_id=share_id,
            request=request,
            response=response,
            repo=repo,
            s3_client=s3_client,
            sharelink=sharelink,
            gallery=gallery,
            limit=None,
            offset=0,
        )
        assert payload.cover is not None
        assert payload.cover.photo_id == str(photo_id)
        assert payload.cover.media_type == MediaType.IMAGE
        assert payload.site_url == "https://example.com"
        assert payload.total_size_bytes == 2048
        assert payload.photos[0].width == 1200
        assert payload.photos[0].height == 800
        assert "width" not in payload.cover.model_dump()
        assert "height" not in payload.cover.model_dump()
        repo.record_view.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_build_public_gallery_response_handles_missing_cover_photo_record(self):
        gallery = SimpleNamespace(
            id=uuid4(),
            owner_id=uuid4(),
            owner=SimpleNamespace(display_name="Jane Doe"),
            project_id=None,
            cover_photo_id=uuid4(),
            name="Proof",
            shooting_date=None,
            created_at=datetime(2026, 4, 19, 12, 0, 0),
            public_sort_by="original_filename",
            public_sort_order="asc",
        )
        sharelink = SimpleNamespace(created_at=datetime(2026, 4, 19, 12, 30, 0), project=None)
        photo = SimpleNamespace(
            id=uuid4(),
            thumbnail_object_key="thumb-key",
            object_key="full-key",
            display_name="hero.jpg",
            width=1200,
            height=800,
            media_type=MediaType.IMAGE.value,
            status=PhotoUploadStatus.SUCCESSFUL,
            playback_object_key=None,
            duration_ms=None,
            processing_error=None,
        )
        repo = MagicMock()
        repo.get_photo_stats_by_gallery = AsyncMock(return_value=GalleryPhotoStats(photo_count=1, total_size_bytes=1024))
        repo.get_photos_by_gallery_id = AsyncMock(return_value=[photo])
        repo.get_photo_by_id_and_gallery = AsyncMock(return_value=None)
        repo.record_view = AsyncMock()
        repo.db.execute = AsyncMock(return_value=SimpleNamespace(scalar_one_or_none=lambda: None))
        s3_client = MagicMock()
        s3_client.generate_presigned_urls_batch = AsyncMock(return_value={"thumb-key": "https://example.com/thumb"})
        s3_client.generate_presigned_urls_batch_for_dispositions = AsyncMock(return_value={})
        s3_client.generate_presigned_url_async = AsyncMock(return_value="https://example.com/cover-full")
        request = SimpleNamespace(base_url="https://example.com/", client=None, headers={})

        payload = await _build_public_gallery_response(
            share_id=uuid4(),
            request=request,
            response=Response(),
            repo=repo,
            s3_client=s3_client,
            sharelink=sharelink,
            gallery=gallery,
            limit=None,
            offset=0,
        )

        assert payload.cover is not None
        assert payload.cover.photo_id == str(photo.id)

        repo.get_photos_by_gallery_id = AsyncMock(side_effect=[[], [photo]])
        gallery.cover_photo_id = None

        paginated_payload = await _build_public_gallery_response(
            share_id=uuid4(),
            request=request,
            response=Response(),
            repo=repo,
            s3_client=s3_client,
            sharelink=sharelink,
            gallery=gallery,
            limit=20,
            offset=20,
        )

        assert paginated_payload.photos == []
        assert paginated_payload.cover is not None
        assert paginated_payload.cover.photo_id == str(photo.id)

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("thumbnail_urls", "full_urls"),
        [
            ({"thumb-key": "https://example.com/thumb"}, {}),
            ({}, {"full-key": "https://example.com/full"}),
        ],
    )
    async def test_build_public_gallery_response_omits_cover_when_fallback_presign_fails(
        self,
        thumbnail_urls,
        full_urls,
    ):
        photo_id = uuid4()
        photo = SimpleNamespace(
            id=photo_id,
            thumbnail_object_key="thumb-key",
            object_key="full-key",
            display_name="hero.jpg",
            width=1200,
            height=800,
            media_type=MediaType.IMAGE.value,
            status=PhotoUploadStatus.SUCCESSFUL,
            playback_object_key=None,
            duration_ms=None,
            processing_error=None,
        )
        gallery = SimpleNamespace(
            id=uuid4(),
            owner_id=uuid4(),
            owner=SimpleNamespace(display_name="Jane Doe"),
            project_id=None,
            cover_photo_id=photo_id,
            name="Proof",
            shooting_date=None,
            created_at=datetime(2026, 4, 19, 12, 0, 0),
            public_sort_by="original_filename",
            public_sort_order="asc",
        )
        repo = MagicMock()
        repo.get_photo_stats_by_gallery = AsyncMock(return_value=GalleryPhotoStats(photo_count=1, total_size_bytes=1024))
        repo.get_photos_by_gallery_id = AsyncMock(return_value=[photo])
        repo.get_photo_by_id_and_gallery = AsyncMock(return_value=photo)
        repo.record_view = AsyncMock()
        s3_client = MagicMock()
        s3_client.generate_presigned_urls_batch = AsyncMock(return_value=thumbnail_urls)
        s3_client.generate_presigned_urls_batch_for_dispositions = AsyncMock(return_value=full_urls)
        s3_client.generate_presigned_url_async = AsyncMock(side_effect=ClientError({"Error": {"Code": "NoSuchKey", "Message": "not found"}}, "GetObject"))

        payload = await _build_public_gallery_response(
            share_id=uuid4(),
            request=SimpleNamespace(base_url="https://example.com/", client=None, headers={}),
            response=Response(),
            repo=repo,
            s3_client=s3_client,
            sharelink=SimpleNamespace(created_at=datetime(2026, 4, 19, 12, 30, 0), project=None),
            gallery=gallery,
            limit=None,
            offset=0,
        )

        assert payload.cover is None

    @pytest.mark.asyncio
    async def test_build_public_project_response_rejects_missing_project(self):
        with pytest.raises(HTTPException) as exc_info:
            await _build_public_project_response(
                share_id=uuid4(),
                request=SimpleNamespace(client=None, headers={}, base_url="https://example.com/"),
                response=Response(),
                project_repo=MagicMock(),
                gallery_repo=MagicMock(),
                s3_client=MagicMock(),
                sharelink=SimpleNamespace(project=None),
            )

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "Project not found"

    @pytest.mark.asyncio
    async def test_build_public_project_response_includes_appearance_from_project(self):
        """Project share response carries appearance from the project columns (not the first gallery)."""
        gallery = SimpleNamespace(
            id=uuid4(),
            name="First Gallery",
            cover_photo_id=None,
            cover_focal_x=25.0,
            cover_focal_y=75.0,
            cover_display_option="text_block",
            public_photo_spacing="large",
            public_color_scheme="dark",
        )
        project = SimpleNamespace(
            id=uuid4(),
            name="Test Project",
            shooting_date=None,
            created_at=datetime(2026, 7, 8, 12, 0, 0),
            owner=SimpleNamespace(display_name="Alice"),
            cover_photo_id=None,
            cover_focal_x=42.0,
            cover_focal_y=58.0,
            cover_display_option="text_block",
            public_photo_spacing="large",
            public_color_scheme="dark",
        )
        sharelink = SimpleNamespace(
            created_at=datetime(2026, 7, 8, 12, 30, 0),
            project=project,
        )
        project_repo = MagicMock()
        project_repo.get_visible_project_folders = AsyncMock(return_value=[gallery])
        gallery_repo = MagicMock()
        gallery_repo.get_gallery_list_enrichment = AsyncMock(return_value=({}, {}, 0, {}, {}))
        gallery_repo.get_photo_by_id_and_gallery = AsyncMock(return_value=None)
        gallery_repo.get_photos_by_gallery_id = AsyncMock(return_value=[])
        s3_client = MagicMock()
        s3_client.generate_presigned_urls_batch = AsyncMock(return_value={})
        s3_client.generate_presigned_url_async = AsyncMock(return_value="https://example.com/cover")

        payload = await _build_public_project_response(
            share_id=uuid4(),
            request=SimpleNamespace(client=None, headers={}, base_url="https://example.com/"),
            response=Response(),
            project_repo=project_repo,
            gallery_repo=gallery_repo,
            s3_client=s3_client,
            sharelink=sharelink,
            record_view=False,
        )

        assert payload.appearance.cover_focal_x == 42.0
        assert payload.appearance.cover_focal_y == 58.0
        assert payload.appearance.cover_display_option == "text_block"
        assert payload.appearance.photo_spacing == "large"
        assert payload.appearance.color_scheme == "dark"

    @pytest.mark.asyncio
    async def test_build_public_project_response_excludes_video_cover_without_playback(self):
        """A project video cover must have a playable derivative before it is exposed."""
        cover_photo_id = uuid4()
        project = SimpleNamespace(
            id=uuid4(),
            name="Test Project",
            shooting_date=None,
            created_at=datetime(2026, 7, 8, 12, 0, 0),
            owner=SimpleNamespace(display_name="Alice"),
            cover_photo_id=cover_photo_id,
            cover_focal_x=50.0,
            cover_focal_y=50.0,
            cover_display_option="centered_title",
            public_photo_spacing="medium",
            public_color_scheme="light",
        )
        cover_photo = SimpleNamespace(
            id=cover_photo_id,
            status=PhotoUploadStatus.SUCCESSFUL,
            media_type=MediaType.VIDEO.value,
            thumbnail_object_key="poster-key",
            playback_object_key=None,
            object_key="original.mov",
        )
        project_repo = MagicMock()
        project_repo.get_visible_project_folders = AsyncMock(return_value=[])
        project_repo.get_photo_by_id_for_project = AsyncMock(return_value=cover_photo)
        gallery_repo = MagicMock()
        gallery_repo.get_gallery_list_enrichment = AsyncMock(return_value=({}, {}, 0, {}, {}))
        s3_client = MagicMock()
        s3_client.generate_presigned_urls_batch_for_dispositions = AsyncMock()

        payload = await _build_public_project_response(
            share_id=uuid4(),
            request=SimpleNamespace(client=None, headers={}, base_url="https://example.com/"),
            response=Response(),
            project_repo=project_repo,
            gallery_repo=gallery_repo,
            s3_client=s3_client,
            sharelink=SimpleNamespace(created_at=datetime(2026, 7, 8, 12, 30, 0), project=project),
            record_view=False,
        )

        assert payload.cover is None
        s3_client.generate_presigned_urls_batch_for_dispositions.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_build_public_project_response_uses_default_appearance_when_no_galleries(self):
        """When project has zero visible galleries, appearance falls back to defaults."""
        project = SimpleNamespace(
            id=uuid4(),
            name="Empty Project",
            shooting_date=None,
            created_at=datetime(2026, 7, 8, 12, 0, 0),
            owner=SimpleNamespace(display_name="Bob"),
            cover_photo_id=None,
            cover_focal_x=50.0,
            cover_focal_y=50.0,
            cover_display_option="centered_title",
            public_photo_spacing="medium",
            public_color_scheme="light",
        )
        sharelink = SimpleNamespace(
            created_at=datetime(2026, 7, 8, 12, 30, 0),
            project=project,
        )
        project_repo = MagicMock()
        project_repo.get_visible_project_folders = AsyncMock(return_value=[])
        gallery_repo = MagicMock()
        gallery_repo.get_gallery_list_enrichment = AsyncMock(return_value=({}, {}, 0, {}, {}))
        gallery_repo.get_photo_by_id_and_gallery = AsyncMock(return_value=None)
        gallery_repo.get_photos_by_gallery_id = AsyncMock(return_value=[])
        s3_client = MagicMock()
        s3_client.generate_presigned_urls_batch = AsyncMock(return_value={})
        s3_client.generate_presigned_url_async = AsyncMock(return_value="https://example.com/cover")

        payload = await _build_public_project_response(
            share_id=uuid4(),
            request=SimpleNamespace(client=None, headers={}, base_url="https://example.com/"),
            response=Response(),
            project_repo=project_repo,
            gallery_repo=gallery_repo,
            s3_client=s3_client,
            sharelink=sharelink,
            record_view=False,
        )

        assert payload.appearance.cover_focal_x == 50.0
        assert payload.appearance.cover_focal_y == 50.0
        assert payload.appearance.cover_display_option == "centered_title"
        assert payload.appearance.photo_spacing == "medium"
        assert payload.appearance.color_scheme == "light"

    def test_gallery_scope_helpers_reject_wrong_sharelink_shapes(self):
        with pytest.raises(HTTPException) as scope_exc:
            _ensure_gallery_share_scope(SimpleNamespace(scope_type=ShareScopeType.PROJECT.value))
        assert scope_exc.value.status_code == 404
        assert scope_exc.value.detail == "Gallery share not found"

        with pytest.raises(HTTPException) as missing_gallery_exc:
            _require_gallery_share_id(
                SimpleNamespace(scope_type=ShareScopeType.GALLERY.value, gallery_id=None),
            )
        assert missing_gallery_exc.value.status_code == 404
        assert missing_gallery_exc.value.detail == "Gallery not found"

    @pytest.mark.asyncio
    async def test_get_photos_by_sharelink_rejects_gallery_share_without_gallery(self):
        with pytest.raises(HTTPException) as exc_info:
            await get_photos_by_sharelink(
                share_id=uuid4(),
                request=SimpleNamespace(client=None, headers={}, base_url="https://example.com/"),
                response=Response(),
                repo=MagicMock(),
                gallery_repo=MagicMock(),
                project_repo=MagicMock(),
                sharelink=SimpleNamespace(scope_type=ShareScopeType.GALLERY.value, gallery=None),
                s3_client=MagicMock(),
            )

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "Gallery not found"

    @pytest.mark.asyncio
    async def test_get_public_photos_by_ids_rejects_project_share_without_project_id(self):
        with pytest.raises(HTTPException) as exc_info:
            await get_public_photos_by_ids(
                share_id=uuid4(),
                response=Response(),
                photo_ids=[uuid4()],
                repo=MagicMock(),
                sharelink=SimpleNamespace(scope_type=ShareScopeType.PROJECT.value, project_id=None),
                s3_client=MagicMock(),
            )

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "Project not found"

    @pytest.mark.asyncio
    async def test_get_public_photos_by_ids_excludes_video_without_playback(self):
        photo_id = uuid4()
        photo = SimpleNamespace(
            id=photo_id,
            status=PhotoUploadStatus.SUCCESSFUL,
            media_type=MediaType.VIDEO.value,
            thumbnail_object_key="poster-key",
            playback_object_key=None,
            object_key="original.mov",
        )
        repo = MagicMock()
        repo.get_photos_by_ids_and_gallery = AsyncMock(return_value=[photo])
        s3_client = MagicMock()
        s3_client.generate_presigned_urls_batch = AsyncMock()
        s3_client.generate_presigned_urls_batch_for_dispositions = AsyncMock()

        result = await get_public_photos_by_ids(
            share_id=uuid4(),
            response=Response(),
            photo_ids=[photo_id],
            repo=repo,
            sharelink=SimpleNamespace(
                scope_type=ShareScopeType.GALLERY.value,
                gallery_id=uuid4(),
            ),
            s3_client=s3_client,
        )

        assert result == []
        s3_client.generate_presigned_urls_batch.assert_not_awaited()
        s3_client.generate_presigned_urls_batch_for_dispositions.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_public_gallery_excludes_video_without_playback(self):
        video = SimpleNamespace(
            id=uuid4(),
            status=PhotoUploadStatus.SUCCESSFUL,
            media_type=MediaType.VIDEO.value,
            thumbnail_object_key="poster-key",
            playback_object_key=None,
            object_key="original.mov",
            display_name="original.mov",
            duration_ms=1000,
            width=1920,
            height=1080,
            processing_error=None,
        )
        gallery = SimpleNamespace(
            id=uuid4(),
            owner=SimpleNamespace(display_name="Jane Doe"),
            project_id=None,
            cover_photo_id=None,
            name="Proof",
            shooting_date=None,
            created_at=datetime(2026, 7, 12, 12, 0, 0),
            public_sort_by="original_filename",
            public_sort_order="asc",
        )
        repo = MagicMock()
        repo.get_photo_stats_by_gallery = AsyncMock(return_value=GalleryPhotoStats(photo_count=1, total_size_bytes=1024))
        repo.get_photos_by_gallery_id = AsyncMock(return_value=[video])
        repo.record_view = AsyncMock()
        s3_client = MagicMock()
        s3_client.generate_presigned_urls_batch = AsyncMock(return_value={})
        s3_client.generate_presigned_urls_batch_for_dispositions = AsyncMock(return_value={})

        payload = await _build_public_gallery_response(
            share_id=uuid4(),
            request=SimpleNamespace(base_url="https://example.com/", client=None, headers={}),
            response=Response(),
            repo=repo,
            s3_client=s3_client,
            sharelink=SimpleNamespace(
                created_at=datetime(2026, 7, 12, 12, 30, 0),
                project=None,
            ),
            gallery=gallery,
            limit=None,
            offset=0,
        )

        assert payload.photos == []
        assert payload.cover is None
        s3_client.generate_presigned_urls_batch_for_dispositions.assert_awaited_once_with({})

    @pytest.mark.asyncio
    async def test_download_all_photos_zip_rejects_project_share_without_project_id(self):
        with pytest.raises(HTTPException) as exc_info:
            await download_all_photos_zip(
                share_id=uuid4(),
                zip_wait_id=None,
                client=PublicZipClient("ip", "visitor"),
                admission=ZipPermit(MagicMock()),
                repo=MagicMock(),
                downloads=MagicMock(),
                sharelink=SimpleNamespace(scope_type=ShareScopeType.PROJECT.value, project_id=None),
            )

        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "Project not found"

    def test_get_photos_by_sharelink_returns_410_for_expired_link(self, authenticated_client: TestClient, gallery_id_fixture: str):
        expired_at = (datetime.now(UTC) - timedelta(days=1)).isoformat()
        resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"expires_at": expired_at},
        )
        assert resp.status_code == 201
        share_id = resp.json()["id"]

        public_resp = authenticated_client.get(f"/s/{share_id}")
        assert public_resp.status_code == 410
        assert public_resp.headers.get("Cache-Control") == "no-store, max-age=0, must-revalidate"
        assert public_resp.headers.get("Pragma") == "no-cache"
        assert public_resp.headers.get("Expires") == "0"
        unlock_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={"password": "client-pass"})
        assert unlock_resp.status_code == 410
        assert unlock_resp.headers.get("Cache-Control") == "no-store, max-age=0, must-revalidate"
        no_body_unlock_resp = authenticated_client.post(f"/s/{share_id}/unlock")
        assert no_body_unlock_resp.status_code == 410

    def test_get_photos_by_sharelink_returns_404_for_inactive_link(self, authenticated_client: TestClient, gallery_id_fixture: str):
        create_resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"expires_at": "2099-01-01T00:00:00Z"},
        )
        assert create_resp.status_code == 201
        share_id = create_resp.json()["id"]

        patch_resp = authenticated_client.patch(
            f"/galleries/{gallery_id_fixture}/share-links/{share_id}",
            json={"is_active": False},
        )
        assert patch_resp.status_code == 200

        public_resp = authenticated_client.get(f"/s/{share_id}")
        assert public_resp.status_code == 404
        assert public_resp.headers.get("Cache-Control") == "no-store, max-age=0, must-revalidate"
        unlock_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={"password": "client-pass"})
        assert unlock_resp.status_code == 404
        assert unlock_resp.headers.get("Cache-Control") == "no-store, max-age=0, must-revalidate"
        no_body_unlock_resp = authenticated_client.post(f"/s/{share_id}/unlock")
        assert no_body_unlock_resp.status_code == 404

    def test_password_protected_gallery_share_uses_unlock_cookie_for_public_routes(self, authenticated_client: TestClient, gallery_id_fixture: str):
        photo_id = upload_photo_via_presigned(authenticated_client, gallery_id_fixture, b"protected", "protected.jpg")
        create_resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"expires_at": "2099-01-01T00:00:00Z", "password": "client-pass"},
        )
        assert create_resp.status_code == 201
        share_id = create_resp.json()["id"]
        assert create_resp.json()["has_password"] is True
        assert "password" not in create_resp.json()
        assert "password_hash" not in create_resp.json()

        missing_resp = authenticated_client.get(f"/s/{share_id}")
        assert missing_resp.status_code == 401
        assert missing_resp.headers.get("WWW-Authenticate") == 'ShareLinkPassword realm="viewport"'

        wrong_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={"password": "wrong-pass"})
        assert wrong_resp.status_code == 401

        short_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={"password": "short"})
        assert short_resp.status_code == 401

        long_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={"password": "a" * 73})
        assert long_resp.status_code == 401

        multibyte_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={"password": "é" * 37})
        assert multibyte_resp.status_code == 401

        missing_unlock_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={})
        assert missing_unlock_resp.status_code == 401
        no_body_unlock_resp = authenticated_client.post(f"/s/{share_id}/unlock")
        assert no_body_unlock_resp.status_code == 401

        missing_share_no_body_resp = authenticated_client.post(f"/s/{uuid4()}/unlock")
        assert missing_share_no_body_resp.status_code == 404

        owner_after_denied = authenticated_client.get(f"/galleries/{gallery_id_fixture}/share-links").json()[0]
        assert owner_after_denied["views"] == 0

        missing_by_ids_resp = authenticated_client.get(f"/s/{share_id}/photos/by-ids?photo_ids={photo_id}")
        assert missing_by_ids_resp.status_code == 401

        missing_zip_resp = authenticated_client.get(f"/s/{share_id}/download/all")
        assert missing_zip_resp.status_code == 401
        missing_zip_head_resp = authenticated_client.head(f"/s/{share_id}/download/all")
        assert missing_zip_head_resp.status_code == 401

        unlock_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={"password": "client-pass"})
        assert unlock_resp.status_code == 204
        set_cookie = unlock_resp.headers.get("set-cookie", "")
        assert "viewport-share-access-" in set_cookie
        assert "HttpOnly" in set_cookie
        assert "SameSite=lax" in set_cookie
        assert "client-pass" not in set_cookie

        public_resp = authenticated_client.get(f"/s/{share_id}")
        assert public_resp.status_code == 200
        assert public_resp.json()["scope_type"] == "gallery"

        by_ids_resp = authenticated_client.get(f"/s/{share_id}/photos/by-ids?photo_ids={photo_id}")
        assert by_ids_resp.status_code == 200
        assert by_ids_resp.json()[0]["photo_id"] == photo_id

        zip_resp = authenticated_client.get(f"/s/{share_id}/download/all")
        assert zip_resp.status_code == 200
        assert zip_resp.headers["content-type"].startswith("application/zip")
        zip_head_resp = authenticated_client.head(f"/s/{share_id}/download/all")
        assert zip_head_resp.status_code == 204
        assert zip_head_resp.content == b""

    def test_public_zip_wait_id_is_single_use_and_does_not_count_denials(self, authenticated_client: TestClient, gallery_id_fixture: str) -> None:
        from prometheus_client import REGISTRY

        from viewport.services.zip_admission import MAX_ACTIVE_ZIPS, ZipAdmission, ZipIdentity
        from viewport.zip_stream import ZipPermit

        upload_photo_via_presigned(authenticated_client, gallery_id_fixture, b"queued", "queued.jpg")
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={})
        assert share.status_code == 201
        path = f"/s/{share.json()['id']}/download/all"
        wait = {"zip_wait_id": str(uuid4())}
        assert authenticated_client.get(path, params=wait).status_code == 409
        assert authenticated_client.head(path, params=wait).status_code == 204
        assert authenticated_client.head(path, params={**wait, "zip_cancel": "true"}).status_code == 204
        assert authenticated_client.get(path, params=wait).status_code == 409

        wait = {"zip_wait_id": str(uuid4())}
        assert authenticated_client.head(path, params=wait).status_code == 204

        async def occupy_process() -> list[ZipPermit]:
            service = ZipAdmission()
            permits = []
            for _ in range(MAX_ACTIVE_ZIPS):
                permit = ZipPermit(service)
                await permit.acquire(ZipIdentity("owner", uuid4().hex))
                permits.append(permit)
            return permits

        async def release_process(permits: list[ZipPermit]) -> None:
            for permit in permits:
                await permit.close()

        portal = authenticated_client.portal
        assert portal is not None

        def invalid_outcomes() -> float:
            return REGISTRY.get_sample_value("viewport_zip_outcomes_total", {"scope": "share", "outcome": "invalid_wait"}) or 0

        invalid = invalid_outcomes()
        permits = portal.call(occupy_process)
        try:
            assert authenticated_client.get(path, params={"zip_wait_id": str(uuid4())}).status_code == 409
            assert authenticated_client.get(path, params=wait).status_code == 503
            assert invalid_outcomes() == invalid + 1
        finally:
            portal.call(release_process, permits)

        with mock_zip_s3(b"queued") as get_object:
            download = authenticated_client.get(path, params=wait)
            assert download.status_code == 200
            permits = portal.call(occupy_process)
            try:
                assert authenticated_client.get(path, params=wait).status_code == 409
                assert invalid_outcomes() == invalid + 2
            finally:
                portal.call(release_process, permits)
        get_object.assert_awaited_once()
        with zipfile.ZipFile(io.BytesIO(download.content)) as archive:
            assert archive.read("queued.jpg") == b"queued"
        links = authenticated_client.get(f"/galleries/{gallery_id_fixture}/share-links").json()
        assert links[0]["zip_downloads"] == 1

    def test_public_zip_reservations_prepay_same_download_budget_as_direct(self, authenticated_client: TestClient, gallery_id_fixture: str) -> None:
        upload_photo_via_presigned(authenticated_client, gallery_id_fixture, b"queued", "queued.jpg")
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={})
        assert share.status_code == 201
        path = f"/s/{share.json()['id']}/download/all"
        with mock_zip_s3(b"queued"):
            assert authenticated_client.get(path).status_code == 200
            for _ in range(29):
                wait = {"zip_wait_id": str(uuid4())}
                assert authenticated_client.head(path, params=wait).status_code == 204
                assert authenticated_client.head(path, params=wait).status_code == 204
                assert authenticated_client.get(path, params=wait).status_code == 200
            # A replay or bogus ID is not charged against the exhausted download budget.
            assert authenticated_client.get(path, params=wait).status_code == 409
            assert authenticated_client.get(path, params={"zip_wait_id": str(uuid4())}).status_code == 409
        for rejected in (authenticated_client.get(path), authenticated_client.head(path, params={"zip_wait_id": str(uuid4())})):
            assert rejected.status_code == 429
            assert int(rejected.headers["Retry-After"]) > 0
            assert "X-Zip-Queue" not in rejected.headers

    def test_public_zip_cancel_budget_is_separate_from_zip_preflight(self, authenticated_client: TestClient, gallery_id_fixture: str, monkeypatch: pytest.MonkeyPatch) -> None:
        from viewport.dependencies import get_zip_admission

        upload_photo_via_presigned(authenticated_client, gallery_id_fixture, b"queued", "queued.jpg")
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={})
        assert share.status_code == 201
        path = f"/s/{share.json()['id']}/download/all"
        service = authenticated_client.app.dependency_overrides[get_zip_admission]()
        limit_rate = service.rate_limit

        async def one_per_minute(key: str, *, limit: int, window_seconds: int) -> int | None:
            return await limit_rate(key, limit=1, window_seconds=window_seconds)

        monkeypatch.setattr(service, "rate_limit", one_per_minute)
        params = {"zip_wait_id": str(uuid4()), "zip_cancel": "true"}
        assert authenticated_client.head(path, params=params).status_code == 204
        limited = authenticated_client.head(path, params=params)
        assert limited.status_code == 429
        assert int(limited.headers["Retry-After"]) > 0
        assert "X-Zip-Queue" not in limited.headers
        assert authenticated_client.head(path).status_code == 204

    def test_public_zip_bogus_ticket_attempts_have_separate_budget(self, authenticated_client: TestClient, gallery_id_fixture: str, monkeypatch: pytest.MonkeyPatch) -> None:
        from viewport.dependencies import get_zip_admission
        from viewport.repositories.sharelink_repository import ShareLinkRepository

        upload_photo_via_presigned(authenticated_client, gallery_id_fixture, b"direct", "direct.jpg")
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={})
        assert share.status_code == 201
        path = f"/s/{share.json()['id']}/download/all"
        service = authenticated_client.app.dependency_overrides[get_zip_admission]()
        rate_limit = service.rate_limit

        async def short_attempt_limit(key: str, *, limit: int, window_seconds: int) -> int | None:
            return await rate_limit(key, limit=1 if ":ticket_attempt:" in key else limit, window_seconds=window_seconds)

        monkeypatch.setattr(service, "rate_limit", short_attempt_limit)
        wait = {"zip_wait_id": str(uuid4())}
        assert authenticated_client.head(path, params=wait).status_code == 204
        assert authenticated_client.get(path, params={"zip_wait_id": str(uuid4())}).status_code == 409
        limited = authenticated_client.get(path, params={"zip_wait_id": str(uuid4())})
        assert limited.status_code == 429
        assert int(limited.headers["Retry-After"]) > 0
        assert "X-Zip-Queue" not in limited.headers
        with monkeypatch.context() as patching:
            lookup = AsyncMock(side_effect=AssertionError("blocked attempt reached share lookup"))
            patching.setattr(ShareLinkRepository, "get_sharelink_for_public_access", lookup)
            assert authenticated_client.get(path, params={**wait, "include_videos": "false"}).status_code == 429
            assert authenticated_client.get(f"/s/{uuid4()}/download/all", params=wait).status_code == 429
            lookup.assert_not_awaited()
        with mock_zip_s3(b"direct"):
            assert authenticated_client.get(path, params=wait).status_code == 200
            assert authenticated_client.get(path, params=wait).status_code == 429
            assert authenticated_client.get(path).status_code == 200

    def test_public_zip_rate_limit_precedes_share_lookup(self, authenticated_client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
        from viewport.dependencies import get_zip_admission
        from viewport.repositories.sharelink_repository import ShareLinkRepository

        service = authenticated_client.app.dependency_overrides[get_zip_admission]()
        limit_rate = service.rate_limit

        async def one_per_minute(key: str, *, limit: int, window_seconds: int) -> int | None:
            return await limit_rate(key, limit=1, window_seconds=window_seconds)

        monkeypatch.setattr(service, "rate_limit", one_per_minute)
        path = f"/s/{uuid4()}/download/all"
        params = {"zip_wait_id": str(uuid4())}
        assert authenticated_client.head(path, params=params).status_code == 404
        lookup = AsyncMock(side_effect=AssertionError("rate-limited request reached share lookup"))
        monkeypatch.setattr(ShareLinkRepository, "get_sharelink_for_public_access", lookup)
        rejected = authenticated_client.head(path, params=params)
        assert rejected.status_code == 429
        assert "X-Zip-Queue" not in rejected.headers

    def test_public_zip_invalid_project_child_never_enters_queue(self, authenticated_client: TestClient, gallery_id_fixture: str) -> None:
        project = authenticated_client.post("/projects", json={"name": "ZIP project"})
        assert project.status_code == 201
        project_id = project.json()["id"]
        share = authenticated_client.post(f"/projects/{project_id}/share-links", json={})
        assert share.status_code == 201
        url = f"/s/{share.json()['id']}/galleries/{gallery_id_fixture}/download/all"
        params = {"zip_wait_id": str(uuid4())}
        response = authenticated_client.head(url, params=params)
        assert response.status_code == 404
        assert "X-Zip-Queue" not in response.headers
        gallery = authenticated_client.post(f"/projects/{project_id}/galleries", json={"name": "Delivery", "project_visibility": "listed"})
        assert gallery.status_code == 201
        gallery_id = gallery.json()["id"]
        upload_photo_via_presigned(authenticated_client, gallery_id, b"photo", "photo.jpg")
        valid = f"/s/{share.json()['id']}/galleries/{gallery_id}/download/all"
        assert authenticated_client.head(valid, params=params).status_code == 204

    def test_public_zip_queue_caps_real_owner_across_shares(self, authenticated_client: TestClient, gallery_id_fixture: str, monkeypatch: pytest.MonkeyPatch) -> None:
        from viewport import zip_http

        monkeypatch.setattr(zip_http, "get_auth_rate_limit_settings", lambda: SimpleNamespace(trusted_proxy_cidrs="127.0.0.1/32"))
        upload_photo_via_presigned(authenticated_client, gallery_id_fixture, b"queued", "queued.jpg")
        held: list[tuple[str, dict[str, str], dict[str, str]]] = []
        try:
            for i in range(4):
                share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={})
                assert share.status_code == 201
                path = f"/s/{share.json()['id']}/download/all"
                headers = {"X-Forwarded-For": f"192.0.2.{i + 1}"}
                params = {"zip_wait_id": str(uuid4())}
                result = authenticated_client.head(path, headers=headers, params=params)
                held.append((path, headers, params))
                if i < 3:
                    assert result.status_code == 204
                else:
                    assert result.status_code == 429
                    assert result.headers["X-Zip-Queue"] == "waiting"
                    assert authenticated_client.head(path, headers=headers).status_code == 204
        finally:
            for path, headers, params in held:
                cancelled = authenticated_client.head(path, headers=headers, params={**params, "zip_cancel": "true"})
                assert cancelled.status_code == 204

    def test_password_header_rejects_bcrypt_truncation_bypass(
        self,
        authenticated_client: TestClient,
        gallery_id_fixture: str,
    ):
        password = "a" * 72
        create_resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"expires_at": "2099-01-01T00:00:00Z", "password": password},
        )
        assert create_resp.status_code == 201
        share_id = create_resp.json()["id"]

        overlong_header_resp = authenticated_client.get(
            f"/s/{share_id}",
            headers={"X-Viewport-Share-Password": f"{password}extra"},
        )
        assert overlong_header_resp.status_code == 401

        valid_header_resp = authenticated_client.get(
            f"/s/{share_id}",
            headers={"X-Viewport-Share-Password": password},
        )
        assert valid_header_resp.status_code == 200

    def test_public_single_photo_download_redirects_and_records_counter(
        self,
        authenticated_client: TestClient,
        gallery_id_fixture: str,
    ):
        photo_id = _upload_photo(authenticated_client, gallery_id_fixture, b"single", "single.jpg")
        create_resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"expires_at": "2099-01-01T00:00:00Z"},
        )
        assert create_resp.status_code == 201
        share_id = create_resp.json()["id"]

        head_resp = authenticated_client.head(f"/s/{share_id}/photos/{photo_id}/download")
        assert head_resp.status_code == 204
        assert head_resp.content == b""

        with patch(
            "viewport.api.public.AsyncS3Client.generate_presigned_url_async",
            new_callable=AsyncMock,
            return_value="https://storage.example/public-single-download",
        ) as mock_presign:
            response = authenticated_client.get(
                f"/s/{share_id}/photos/{photo_id}/download",
                follow_redirects=False,
            )

        assert response.status_code == 303
        assert response.headers["location"] == "https://storage.example/public-single-download"
        assert mock_presign.await_args.kwargs["response_content_disposition"] == 'attachment; filename="single.jpg"'

        owner_link = authenticated_client.get(f"/galleries/{gallery_id_fixture}/share-links").json()[0]
        assert owner_link["single_downloads"] == 1

    def test_password_unlock_cookie_uses_samesite_none_for_cross_origin_https(
        self,
        authenticated_client: TestClient,
        gallery_id_fixture: str,
    ):
        create_resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"expires_at": "2099-01-01T00:00:00Z", "password": "client-pass"},
        )
        assert create_resp.status_code == 201
        share_id = create_resp.json()["id"]

        unlock_resp = authenticated_client.post(
            f"/s/{share_id}/unlock",
            json={"password": "client-pass"},
            headers={
                "Origin": "https://client.example.com",
                "X-Forwarded-Proto": "https",
                "Host": "api.example.com",
            },
        )

        assert unlock_resp.status_code == 204
        set_cookie = unlock_resp.headers.get("set-cookie", "")
        assert "viewport-share-access-" in set_cookie
        assert "HttpOnly" in set_cookie
        assert "Secure" in set_cookie
        assert "samesite=none" in set_cookie.lower()
        assert "client-pass" not in set_cookie

    def test_password_protected_project_share_uses_unlock_cookie_for_public_routes(self, authenticated_client: TestClient):
        project_resp = authenticated_client.post("/projects", json={"name": "Protected Project"})
        assert project_resp.status_code == 201
        project_id = project_resp.json()["id"]
        gallery_resp = authenticated_client.post(
            f"/projects/{project_id}/galleries",
            json={"name": "Delivery", "project_visibility": "listed"},
        )
        assert gallery_resp.status_code == 201
        gallery_id = gallery_resp.json()["id"]
        photo_id = _upload_photo(authenticated_client, gallery_id, b"project", "project.jpg")

        create_resp = authenticated_client.post(
            f"/projects/{project_id}/share-links",
            json={"expires_at": "2099-01-01T00:00:00Z", "password": "client-pass"},
        )
        assert create_resp.status_code == 201
        share_id = create_resp.json()["id"]

        assert authenticated_client.get(f"/s/{share_id}").status_code == 401
        assert authenticated_client.get(f"/s/{share_id}/galleries/{gallery_id}").status_code == 401
        assert authenticated_client.get(f"/s/{share_id}/photos/by-ids?photo_ids={photo_id}").status_code == 401
        assert authenticated_client.get(f"/s/{share_id}/download/all").status_code == 401
        assert authenticated_client.get(f"/s/{share_id}/galleries/{gallery_id}/download/all").status_code == 401
        assert authenticated_client.head(f"/s/{share_id}/download/all").status_code == 401
        assert authenticated_client.head(f"/s/{share_id}/galleries/{gallery_id}/download/all").status_code == 401

        unlock_resp = authenticated_client.post(f"/s/{share_id}/unlock", json={"password": "client-pass"})
        assert unlock_resp.status_code == 204
        assert "viewport-share-access-" in unlock_resp.headers.get("set-cookie", "")

        root_resp = authenticated_client.get(f"/s/{share_id}")
        assert root_resp.status_code == 200
        assert root_resp.json()["scope_type"] == "project"

        nested_resp = authenticated_client.get(f"/s/{share_id}/galleries/{gallery_id}")
        assert nested_resp.status_code == 200
        assert nested_resp.json()["gallery_name"] == "Delivery"

        by_ids_resp = authenticated_client.get(f"/s/{share_id}/photos/by-ids?photo_ids={photo_id}")
        assert by_ids_resp.status_code == 200
        assert by_ids_resp.json()[0]["photo_id"] == photo_id

        with mock_zip_s3():
            project_zip_resp = authenticated_client.get(f"/s/{share_id}/download/all")
            assert project_zip_resp.status_code == 200

            gallery_zip_resp = authenticated_client.get(f"/s/{share_id}/galleries/{gallery_id}/download/all")
            assert gallery_zip_resp.status_code == 200

        project_zip_head_resp = authenticated_client.head(f"/s/{share_id}/download/all")
        assert project_zip_head_resp.status_code == 204
        assert project_zip_head_resp.content == b""

        gallery_zip_head_resp = authenticated_client.head(f"/s/{share_id}/galleries/{gallery_id}/download/all")
        assert gallery_zip_head_resp.status_code == 204
        assert gallery_zip_head_resp.content == b""

    def test_get_photos_by_sharelink_uses_saved_gallery_sort_settings(self, authenticated_client: TestClient, gallery_id_fixture: str):
        _upload_photo(authenticated_client, gallery_id_fixture, b"one", "a.jpg")
        _upload_photo(authenticated_client, gallery_id_fixture, b"two", "b.jpg")

        resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"gallery_id": gallery_id_fixture, "expires_at": "2099-01-01T00:00:00Z"},
        )
        assert resp.status_code == 201
        share_id = resp.json()["id"]

        asc_resp = authenticated_client.get(f"/s/{share_id}")
        assert asc_resp.status_code == 200
        asc_names = [photo["filename"] for photo in asc_resp.json()["photos"]]
        assert asc_names == ["a.jpg", "b.jpg"]

        patch_resp = authenticated_client.patch(
            f"/galleries/{gallery_id_fixture}",
            json={"public_sort_by": "original_filename", "public_sort_order": "desc"},
        )
        assert patch_resp.status_code == 200

        desc_resp = authenticated_client.get(f"/s/{share_id}")
        assert desc_resp.status_code == 200
        desc_names = [photo["filename"] for photo in desc_resp.json()["photos"]]
        assert desc_names == ["b.jpg", "a.jpg"]

    def test_get_photos_by_sharelink_and_urls(self, authenticated_client: TestClient, gallery_id_fixture: str):
        # Upload two photos
        _p1 = _upload_photo(authenticated_client, gallery_id_fixture, b"one", "a.jpg")
        _p2 = _upload_photo(authenticated_client, gallery_id_fixture, b"two", "b.jpg")

        gallery_detail_resp = authenticated_client.get(f"/galleries/{gallery_id_fixture}")
        assert gallery_detail_resp.status_code == 200
        expected_total_size = gallery_detail_resp.json()["total_size_bytes"]

        # Create sharelink for gallery
        resp = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={"gallery_id": gallery_id_fixture, "expires_at": "2099-01-01T00:00:00Z"})
        assert resp.status_code == 201
        share_id = resp.json()["id"]

        # Public gallery listing - now includes presigned URLs directly
        public_resp = authenticated_client.get(f"/s/{share_id}?limit=1")
        assert public_resp.status_code == 200
        assert public_resp.headers.get("Cache-Control") == "no-store, max-age=0, must-revalidate"
        data = public_resp.json()
        assert "photos" in data
        assert data["total_size_bytes"] == expected_total_size
        assert isinstance(data["photos"], list)
        assert len(data["photos"]) == 1

        # Check filenames are present
        names = [p["filename"] for p in data["photos"]]
        assert any("a.jpg" in n or "b.jpg" in n for n in names)

        # Check that presigned URLs are included in the response
        for photo in data["photos"]:
            assert "full_url" in photo
            assert "thumbnail_url" in photo
            assert isinstance(photo["full_url"], str)
            assert isinstance(photo["thumbnail_url"], str)
            assert isinstance(photo["width"], int)
            assert isinstance(photo["height"], int)
            assert photo["full_url"].startswith("http")
            assert photo["thumbnail_url"].startswith("http")
            # presigned urls generated by boto3 include X-Amz-Algorithm or X-Amz-Signature
            assert ("X-Amz-Algorithm" in photo["full_url"] or "X-Amz-Signature" in photo["full_url"]) or photo["full_url"].startswith("http://localhost")
            assert ("X-Amz-Algorithm" in photo["thumbnail_url"] or "X-Amz-Signature" in photo["thumbnail_url"]) or photo["thumbnail_url"].startswith("http://localhost")

    def test_public_gallery_uses_shooting_date(self, authenticated_client: TestClient, gallery_id_fixture: str):
        # Set shooting date
        resp = authenticated_client.patch(f"/galleries/{gallery_id_fixture}", json={"shooting_date": "2024-06-10"})
        assert resp.status_code == 200

        # Create sharelink for gallery
        share_resp = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={"gallery_id": gallery_id_fixture, "expires_at": "2099-01-01T00:00:00Z"})
        assert share_resp.status_code == 201
        share_id = share_resp.json()["id"]

        public_resp = authenticated_client.get(f"/s/{share_id}")
        assert public_resp.status_code == 200
        data = public_resp.json()
        assert data.get("date") == "10.06.2024"

    def test_public_gallery_includes_cover_metadata_when_cover_photo_is_set(
        self,
        authenticated_client: TestClient,
        gallery_id_fixture: str,
    ):
        photo_id = _upload_photo(authenticated_client, gallery_id_fixture, b"cover", "cover.jpg")
        set_cover_resp = authenticated_client.post(f"/galleries/{gallery_id_fixture}/cover/{photo_id}")
        assert set_cover_resp.status_code == 200

        share_resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"gallery_id": gallery_id_fixture, "expires_at": "2099-01-01T00:00:00Z"},
        )
        assert share_resp.status_code == 201

        public_resp = authenticated_client.get(f"/s/{share_resp.json()['id']}")
        assert public_resp.status_code == 200
        assert public_resp.json()["cover"]["photo_id"] == photo_id
        assert public_resp.json()["cover"]["media_type"] == "image"

    def test_download_all_404_when_no_photos(self, authenticated_client: TestClient, gallery_id_fixture: str):
        # Create sharelink for empty gallery
        resp = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={"gallery_id": gallery_id_fixture, "expires_at": "2099-01-01T00:00:00Z"})
        share_id = resp.json()["id"]

        # Remove photos from gallery by attempting download on a new empty gallery
        r = authenticated_client.get(f"/s/{share_id}/download/all")
        # Should be 404 because no photos
        assert r.status_code == 404

    def test_download_all_zip_sanitizes_path_like_display_name(self, authenticated_client: TestClient, gallery_id_fixture: str):
        content = b"zip-safe-content"
        photo_id = _upload_photo(authenticated_client, gallery_id_fixture, content, "safe.jpg")

        rename_resp = authenticated_client.patch(
            f"/galleries/{gallery_id_fixture}/photos/{photo_id}/rename",
            json={"filename": "../...jpg"},
        )
        assert rename_resp.status_code == 200

        share_resp = authenticated_client.post(
            f"/galleries/{gallery_id_fixture}/share-links",
            json={"gallery_id": gallery_id_fixture, "expires_at": "2099-01-01T00:00:00Z"},
        )
        assert share_resp.status_code == 201
        share_id = share_resp.json()["id"]

        with mock_zip_s3(content):
            response = authenticated_client.get(f"/s/{share_id}/download/all")
            assert response.status_code == 200

        zip_bytes = io.BytesIO(response.content)
        with zipfile.ZipFile(zip_bytes) as archive:
            names = archive.namelist()

        assert len(names) == 1
        assert names[0] == f"photo-{photo_id}.jpg"
        assert "/" not in names[0]
        assert "\\" not in names[0]

    @pytest.mark.parametrize(
        ("raw_name", "fallback", "expected"),
        [
            ("image.jpg", "fallback.jpg", "image.jpg"),
            ("jpg", "fallback.jpg", "fallback.jpg"),
            ("PNG", "fallback.jpg", "fallback.jpg"),
            ("  spaced   name   .jpg  ", "fallback.jpg", "spaced name .jpg"),
            ("bad?.jpg", "fallback.jpg", "bad_.jpg"),
            ("\x00evil.jpg", "fallback.jpg", "evil.jpg"),
            ("safe\u202egpj.exe", "fallback.jpg", "safegpj.exe"),
            ("...hidden...", "fallback.jpg", "hidden"),
            ("", "fallback.jpg", "fallback.jpg"),
            ("   ", "fallback.jpg", "fallback.jpg"),
            (".", "fallback.jpg", "fallback.jpg"),
            ("..", "fallback.jpg", "fallback.jpg"),
            ("../escape.jpg", "fallback.jpg", "fallback.jpg"),
            ("..\\escape.jpg", "fallback.jpg", "fallback.jpg"),
            ("/abs/path.jpg", "fallback.jpg", "fallback.jpg"),
            ("C:evil.jpg", "fallback.jpg", "fallback.jpg"),
            ("C:\\temp\\a.jpg", "fallback.jpg", "fallback.jpg"),
            ("\\\\server\\share\\a.jpg", "fallback.jpg", "fallback.jpg"),
            ("CON.txt", "fallback.jpg", "fallback.jpg"),
            ("CoM1.log", "fallback.jpg", "fallback.jpg"),
            ("nul", "fallback.jpg", "fallback.jpg"),
            ("safe.jpg:payload.exe", "fallback.jpg", "safe.jpg_payload.exe"),
            ("／etc／passwd", "fallback.jpg", "fallback.jpg"),
            ("\u2215etc\u2215passwd", "fallback.jpg", "fallback.jpg"),
        ],
    )
    def test_sanitize_zip_entry_name_attack_matrix(self, raw_name: str, fallback: str, expected: str):
        assert sanitize_zip_entry_name(raw_name, fallback=fallback) == expected

    def test_sanitize_zip_entry_name_truncates_long_names(self):
        long_name = f"{'я' * 400}.jpeg"
        sanitized = sanitize_zip_entry_name(long_name, fallback="fallback.jpg")

        assert sanitized.endswith(".jpeg")
        assert len(sanitized.encode("utf-8")) <= 255

    @pytest.mark.parametrize(
        ("raw_name", "object_key", "fallback_stem", "expected"),
        [
            ("../name.png", "g/id.jpg", "photo-1", "photo-1.png"),
            ("C:\\temp\\name.jpg", "g/id.jpg", "photo-2", "photo-2.jpg"),
            ("reserved.CON", "g/id.png", "photo-3", "photo-3.png"),
            ("noext", "g/id.jpg", "photo-4", "photo-4.jpg"),
        ],
    )
    def test_build_zip_fallback_name_uses_allowed_extensions(self, raw_name: str, object_key: str, fallback_stem: str, expected: str):
        assert build_zip_fallback_name(raw_name, object_key, fallback_stem) == expected

    def test_download_all_zip_avoids_case_insensitive_filename_collisions(self, authenticated_client: TestClient, gallery_id_fixture: str, db_session):
        _upload_photo(authenticated_client, gallery_id_fixture, b"A", "CAM_0001.jpg")
        _upload_photo(authenticated_client, gallery_id_fixture, b"B", "cam_0001.JPG")
        db_session.expire_all()

        share_resp = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={"gallery_id": gallery_id_fixture, "expires_at": "2099-01-01T00:00:00Z"})
        assert share_resp.status_code == 201
        share_id = share_resp.json()["id"]

        with mock_zip_s3():
            response = authenticated_client.get(f"/s/{share_id}/download/all")
            assert response.status_code == 200

        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            names = archive.namelist()
        assert set(names) == {"CAM_0001.jpg", "cam_0001 (1).JPG"}

    def test_project_share_lists_cover_thumbnails_and_nested_route_rejects_gallery_share(
        self,
        authenticated_client: TestClient,
    ):
        project_resp = authenticated_client.post("/projects", json={"name": "Public Project"})
        assert project_resp.status_code == 201
        project_id = project_resp.json()["id"]
        gallery_resp = authenticated_client.post(
            f"/projects/{project_id}/galleries",
            json={"name": "Delivery", "project_visibility": "listed"},
        )
        assert gallery_resp.status_code == 201
        gallery_id = gallery_resp.json()["id"]

        photo_id = _upload_photo(authenticated_client, gallery_id, b"delivery", "delivery.jpg")
        cover_resp = authenticated_client.post(f"/galleries/{gallery_id}/cover/{photo_id}")
        assert cover_resp.status_code == 200

        project_share_resp = authenticated_client.post(f"/projects/{project_id}/share-links", json={})
        assert project_share_resp.status_code == 201
        project_share_id = project_share_resp.json()["id"]

        root_resp = authenticated_client.get(f"/s/{project_share_id}")
        assert root_resp.status_code == 200
        payload = root_resp.json()
        assert payload["galleries"][0]["cover_thumbnail_url"].startswith("http")

        gallery_share_resp = authenticated_client.post(f"/galleries/{gallery_id}/share-links", json={})
        assert gallery_share_resp.status_code == 201
        nested_on_gallery_share = authenticated_client.get(
            f"/s/{gallery_share_resp.json()['id']}/galleries/{gallery_id}",
        )
        assert nested_on_gallery_share.status_code == 404
        assert nested_on_gallery_share.json()["detail"] == "Project share not found"

    def test_public_photos_by_ids_supports_gallery_and_project_download_all_zip(
        self,
        authenticated_client: TestClient,
    ):
        gallery_resp = authenticated_client.post("/galleries", json={"name": "Gallery Proof"})
        assert gallery_resp.status_code == 201
        gallery_id = gallery_resp.json()["id"]
        gallery_photo_id = _upload_photo(authenticated_client, gallery_id, b"gallery", "gallery.jpg")

        gallery_share_resp = authenticated_client.post(f"/galleries/{gallery_id}/share-links", json={})
        assert gallery_share_resp.status_code == 201
        gallery_share_id = gallery_share_resp.json()["id"]

        gallery_photos_resp = authenticated_client.get(
            f"/s/{gallery_share_id}/photos/by-ids",
            params=[("photo_ids", gallery_photo_id)],
        )
        assert gallery_photos_resp.status_code == 200
        assert [photo["filename"] for photo in gallery_photos_resp.json()] == ["gallery.jpg"]
        assert all(isinstance(photo["width"], int) and isinstance(photo["height"], int) for photo in gallery_photos_resp.json())

        missing_gallery_photos_resp = authenticated_client.get(
            f"/s/{gallery_share_id}/photos/by-ids",
            params=[("photo_ids", str(uuid4()))],
        )
        assert missing_gallery_photos_resp.status_code == 200
        assert missing_gallery_photos_resp.json() == []

        too_many_photo_ids_resp = authenticated_client.get(
            f"/s/{gallery_share_id}/photos/by-ids",
            params=[("photo_ids", str(uuid4())) for _ in range(501)],
        )
        assert too_many_photo_ids_resp.status_code == 422

        project_resp = authenticated_client.post("/projects", json={"name": "Zip Project"})
        assert project_resp.status_code == 201
        project_id = project_resp.json()["id"]
        listed_gallery_resp = authenticated_client.post(
            f"/projects/{project_id}/galleries",
            json={"name": "Delivery", "project_visibility": "listed"},
        )
        assert listed_gallery_resp.status_code == 201
        listed_gallery_id = listed_gallery_resp.json()["id"]

        second_gallery_resp = authenticated_client.post(
            f"/projects/{project_id}/galleries",
            json={"name": "Sneak Peeks", "project_visibility": "listed"},
        )
        assert second_gallery_resp.status_code == 201
        second_gallery_id = second_gallery_resp.json()["id"]

        _upload_photo(authenticated_client, listed_gallery_id, b"one", "first.jpg")
        _upload_photo(authenticated_client, second_gallery_id, b"two", "second.jpg")

        project_share_resp = authenticated_client.post(f"/projects/{project_id}/share-links", json={})
        assert project_share_resp.status_code == 201
        project_share_id = project_share_resp.json()["id"]

        with mock_zip_s3():
            project_zip_resp = authenticated_client.get(f"/s/{project_share_id}/download/all")

        assert project_zip_resp.status_code == 200
        assert project_zip_resp.headers["content-disposition"].startswith(
            f'attachment; filename="project_{project_share_id}.zip"',
        )

        with zipfile.ZipFile(io.BytesIO(project_zip_resp.content)) as archive:
            names = archive.namelist()

        assert any(name.startswith("Delivery - ") for name in names)
        assert any(name.startswith("Sneak Peeks - ") for name in names)

    def test_project_download_all_returns_404_when_visible_project_has_no_photos(
        self,
        authenticated_client: TestClient,
    ):
        project_resp = authenticated_client.post("/projects", json={"name": "Empty Zip Project"})
        assert project_resp.status_code == 201
        project_id = project_resp.json()["id"]

        project_share_resp = authenticated_client.post(f"/projects/{project_id}/share-links", json={})
        assert project_share_resp.status_code == 201

        download_resp = authenticated_client.get(f"/s/{project_share_resp.json()['id']}/download/all")
        assert download_resp.status_code == 404


def test_public_share_route_inventory_is_explicitly_covered(app_client: TestClient):
    app = app_client.app

    expected_routes = {
        ("GET", "/s/{share_id}"),
        ("POST", "/s/{share_id}/unlock"),
        ("GET", "/s/{share_id}/galleries/{gallery_id}"),
        ("GET", "/s/{share_id}/photos/by-ids"),
        ("GET", "/s/{share_id}/galleries/{gallery_id}/download/all"),
        ("GET", "/s/{share_id}/download/all"),
        ("GET", "/s/{share_id}/photos/{photo_id}/download"),
        ("GET", "/s/{share_id}/photos/{photo_id}/download/estimate"),
        ("GET", "/s/{share_id}/galleries/{gallery_id}/download/all/estimate"),
        ("GET", "/s/{share_id}/download/all/estimate"),
        ("GET", "/s/{share_id}/selection/config"),
        ("POST", "/s/{share_id}/selection/session"),
        ("GET", "/s/{share_id}/selection/session/me"),
        ("PUT", "/s/{share_id}/selection/session/items/{photo_id}"),
        ("PATCH", "/s/{share_id}/selection/session/items/{photo_id}"),
        ("PATCH", "/s/{share_id}/selection/session"),
        ("POST", "/s/{share_id}/selection/session/submit"),
    }
    # FastAPI >= 0.137 keeps included routers as internal objects in app.routes,
    # so the stable public surface to assert against is the OpenAPI schema.
    public_routes = {(method.upper(), path) for path, methods in app.openapi()["paths"].items() if path.startswith("/s/{share_id}") for method in methods if method.upper() != "HEAD"}

    assert public_routes == expected_routes


class TestPublicDownloadQuality:
    @pytest.mark.parametrize("quality", ["original", "publication"])
    @pytest.mark.parametrize("include_videos", [False, True])
    def test_public_gallery_zip_contents_and_estimates(self, authenticated_client, gallery_id_fixture, sync_engine, quality, include_videos):
        from tests.download_helpers import seed_download_scope, unpack_download

        scope = seed_download_scope(sync_engine, gallery_id_fixture)
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={}).json()["id"]
        url = f"/s/{share}/download/all"
        params = {"quality": quality, "include_videos": str(include_videos).lower()}
        estimate = authenticated_client.get(url + "/estimate", params={"include_videos": params["include_videos"]})
        assert estimate.status_code == 200
        assert estimate.json() == {
            "image_count": 2,
            "video_count": int(include_videos),
            "available_video_count": 1,
            "original_size_bytes": 30_000_000 if include_videos else 10_000_000,
            "publication_size_bytes": 20_700_000 if include_videos else 700_000,
            "publication_pending_count": 0,
        }
        assert "no-store" in estimate.headers["cache-control"]
        assert authenticated_client.head(url, params=params).status_code == 204
        single_url = f"/s/{share}/photos/{scope['ids']['first']}/download"
        assert authenticated_client.get(single_url + "/estimate").json()["publication_size_bytes"] == 400_000
        assert authenticated_client.head(single_url, params={"quality": quality}).status_code == 204
        link = authenticated_client.get(f"/galleries/{gallery_id_fixture}/share-links").json()[0]
        assert link["zip_downloads"] == link["single_downloads"] == link["views"] == 0
        response = authenticated_client.get(url, params=params)
        assert response.headers["content-type"] == "application/zip"
        assert "no-store" in response.headers["cache-control"]
        prefix, payloads = scope["prefix"], scope["payloads"]
        if quality == "publication":
            expected = {
                "same_publication.jpg": payloads[f"{prefix}/first_publication.jpg"],
                "same_publication (1).jpg": payloads[f"{prefix}/second_publication.jpg"],
            }
            assert response.headers["content-disposition"].endswith('_publication.zip"')
        else:
            expected = {"same.jpg": payloads[f"{prefix}/rotated.jpg"], "same.png": payloads[f"{prefix}/second.png"]}
        if include_videos:
            expected["clip.mp4"] = payloads[f"{prefix}/clip.mp4"]
        assert unpack_download(response) == expected
        with patch("viewport.api.public.AsyncS3Client.generate_presigned_url_async", new_callable=AsyncMock, return_value="https://example.test/file") as presign:
            single = authenticated_client.get(single_url, params={"quality": quality}, follow_redirects=False)
            assert single.status_code == 303
            key = "first_publication.jpg" if quality == "publication" else "rotated.jpg"
            filename = "same_publication.jpg" if quality == "publication" else "same.jpg"
            assert presign.await_args.args[0] == f"{prefix}/{key}"
            assert presign.await_args.kwargs["response_content_disposition"] == f'attachment; filename="{filename}"'
        link = authenticated_client.get(f"/galleries/{gallery_id_fixture}/share-links").json()[0]
        assert link["zip_downloads"] == link["single_downloads"] == 1
        assert link["views"] == 0

    def test_missing_publication_and_pending_rotation_keep_old_full_available(self, authenticated_client, gallery_id_fixture, sync_engine):
        from sqlalchemy.orm import Session

        from tests.download_helpers import seed_download_scope, unpack_download
        from viewport.models.gallery import Photo

        scope = seed_download_scope(sync_engine, gallery_id_fixture)
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={}).json()["id"]
        with Session(sync_engine) as db:
            db.get(Photo, scope["ids"]["first"]).rotation_status = "processing"
            db.commit()
        base = f"/s/{share}/download/all"
        old_jpeg = authenticated_client.get(base + "?quality=publication&include_videos=false")
        assert unpack_download(old_jpeg)["same_publication.jpg"] == scope["payloads"][f"{scope['prefix']}/first_publication.jpg"]
        with Session(sync_engine) as db:
            photo = db.get(Photo, scope["ids"]["first"])
            photo.publication_object_key = photo.publication_file_size = None
            db.commit()
        estimate = authenticated_client.get(base + "/estimate")
        assert estimate.status_code == 200
        assert estimate.json()["publication_pending_count"] == 1
        assert estimate.json()["publication_size_bytes"] is None
        assert len(unpack_download(authenticated_client.get(base))) == 3
        for url in (base, f"/s/{share}/photos/{scope['ids']['first']}/download"):
            for method in ("head", "get"):
                response = getattr(authenticated_client, method)(url + "?quality=publication", follow_redirects=False)
                assert response.status_code == 409
                assert "no-store" in response.headers["cache-control"]
                if method == "get":
                    assert response.json()["detail"] == "Publication files are not ready"

    def test_project_estimate_archive_and_current_gallery_share_visible_scope(self, authenticated_client, sync_engine):
        from sqlalchemy.orm import Session

        from tests.download_helpers import seed_download_scope, unpack_download
        from viewport.models.gallery import Gallery

        project = authenticated_client.post("/projects", json={"name": "Quality Project"}).json()["id"]
        galleries = {}
        scopes = {}
        for name, visibility in (("Delivery", "listed"), ("Hidden", "direct_only"), ("Removed", "listed")):
            gallery = authenticated_client.post(f"/projects/{project}/galleries", json={"name": name, "project_visibility": visibility}).json()["id"]
            galleries[name] = gallery
            scopes[name] = seed_download_scope(sync_engine, gallery)
        with Session(sync_engine) as db:
            from uuid import UUID

            db.get(Gallery, UUID(galleries["Removed"])).is_deleted = True
            db.commit()
        share = authenticated_client.post(f"/projects/{project}/share-links", json={}).json()["id"]
        root = f"/s/{share}/download/all"
        estimate = authenticated_client.get(root + "/estimate?include_videos=false")
        assert estimate.status_code == 200
        assert estimate.json()["image_count"] == 2
        assert estimate.json()["original_size_bytes"] == 10_000_000
        assert estimate.json()["publication_size_bytes"] == 700_000
        assert authenticated_client.head(root + "?quality=publication&include_videos=false").status_code == 204
        entries = unpack_download(authenticated_client.get(root + "?quality=publication&include_videos=false"))
        prefix = scopes["Delivery"]["prefix"]
        assert entries == {
            "Delivery - same_publication.jpg": scopes["Delivery"]["payloads"][f"{prefix}/first_publication.jpg"],
            "Delivery - same_publication (1).jpg": scopes["Delivery"]["payloads"][f"{prefix}/second_publication.jpg"],
        }
        current = f"/s/{share}/galleries/{galleries['Delivery']}/download/all"
        current_estimate = authenticated_client.get(current + "/estimate?include_videos=false")
        assert current_estimate.json() == estimate.json()
        assert authenticated_client.head(current + "?quality=publication&include_videos=false").status_code == 204
        current_response = authenticated_client.get(current + "?quality=publication&include_videos=false")
        assert current_response.headers["content-disposition"] == 'attachment; filename="Delivery_publication.zip"'
        assert set(unpack_download(current_response)) == {"same_publication.jpg", "same_publication (1).jpg"}
        for name in ("Hidden", "Removed"):
            inaccessible = f"/s/{share}/galleries/{galleries[name]}/download/all"
            assert authenticated_client.get(inaccessible + "/estimate").status_code == 404
            assert authenticated_client.head(inaccessible).status_code == 404
            assert authenticated_client.get(inaccessible).status_code == 404
            assert authenticated_client.get(f"/s/{share}/photos/{scopes[name]['ids']['first']}/download/estimate").status_code == 404
        direct_share = authenticated_client.post(f"/galleries/{galleries['Hidden']}/share-links", json={}).json()["id"]
        assert authenticated_client.get(f"/s/{direct_share}/download/all/estimate").json()["image_count"] == 2
        assert len(unpack_download(authenticated_client.get(f"/s/{direct_share}/download/all?quality=publication"))) == 3

    def test_archive_eligibility_does_not_require_display_assets(self, authenticated_client, sync_engine):
        from sqlalchemy.orm import Session

        from tests.download_helpers import seed_download_scope, unpack_download
        from viewport.models.gallery import Photo

        project = authenticated_client.post("/projects", json={"name": "Quality Project"}).json()["id"]
        gallery = authenticated_client.post(f"/projects/{project}/galleries", json={"name": "Delivery", "project_visibility": "listed"}).json()["id"]
        direct_share = authenticated_client.post(f"/galleries/{gallery}/share-links", json={}).json()["id"]
        project_share = authenticated_client.post(f"/projects/{project}/share-links", json={}).json()["id"]
        scope = seed_download_scope(sync_engine, gallery)
        with Session(sync_engine) as db:
            video = db.get(Photo, scope["ids"]["video"])
            video.thumbnail_object_key = ""
            video.playback_object_key = None
            db.commit()

        direct = f"/s/{direct_share}"
        project_gallery = f"/s/{project_share}/galleries/{gallery}"
        archive_scopes = ((direct, ""), (project_gallery, ""), (f"/s/{project_share}", "Delivery - "))
        for base, filename_prefix in archive_scopes:
            url = base + "/download/all"
            for include_videos in (True, False):
                params = {"include_videos": str(include_videos).lower()}
                estimate = authenticated_client.get(url + "/estimate", params=params)
                assert estimate.status_code == 200
                assert estimate.json() == {
                    "image_count": 2,
                    "video_count": int(include_videos),
                    "available_video_count": 1,
                    "original_size_bytes": 30_000_000 if include_videos else 10_000_000,
                    "publication_size_bytes": 20_700_000 if include_videos else 700_000,
                    "publication_pending_count": 0,
                }
                expected_sources = {"same.jpg": "rotated.jpg", "same.png": "second.png"}
                if include_videos:
                    expected_sources["clip.mp4"] = "clip.mp4"
                assert unpack_download(authenticated_client.get(url, params=params)) == {
                    filename_prefix + name: scope["payloads"][f"{scope['prefix']}/{source}"] for name, source in expected_sources.items()
                }

        with Session(sync_engine) as db:
            image = db.get(Photo, scope["ids"]["second"])
            image.thumbnail_object_key = ""
            image.publication_object_key = image.publication_file_size = None
            db.commit()

        for base in (direct, project_gallery):
            display = authenticated_client.get(base)
            assert display.status_code == 200
            assert display.json()["total_photos"] == 1
            assert [photo["photo_id"] for photo in display.json()["photos"]] == [str(scope["ids"]["first"])]

        for base, _ in archive_scopes:
            url = base + "/download/all"
            estimate = authenticated_client.get(url + "/estimate?include_videos=false")
            assert estimate.status_code == 200
            assert estimate.json()["image_count"] == 2
            assert estimate.json()["publication_pending_count"] == 1
            assert estimate.json()["publication_size_bytes"] is None
            assert authenticated_client.head(url + "?include_videos=false").status_code == 204
            publication = url + "?quality=publication&include_videos=false"
            assert authenticated_client.head(publication).status_code == 409
            response = authenticated_client.get(publication)
            assert response.status_code == 409
            assert response.json()["detail"] == "Publication files are not ready"

    def test_video_only_exclusion_empty_and_single_quality_is_original(self, authenticated_client, gallery_id_fixture, sync_engine):
        from sqlalchemy.orm import Session

        from tests.download_helpers import seed_download_scope
        from viewport.models.gallery import Photo, PhotoUploadStatus

        scope = seed_download_scope(sync_engine, gallery_id_fixture)
        with Session(sync_engine) as db:
            for name in ("first", "second"):
                db.get(Photo, scope["ids"][name]).status = PhotoUploadStatus.FAILED
            db.commit()
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={}).json()["id"]
        base = f"/s/{share}/download/all"
        response = authenticated_client.get(base + "/estimate?include_videos=false")
        assert response.json() == {
            "image_count": 0,
            "video_count": 0,
            "available_video_count": 1,
            "original_size_bytes": 0,
            "publication_size_bytes": 0,
            "publication_pending_count": 0,
        }
        assert authenticated_client.head(base + "?include_videos=false").status_code == 404
        assert authenticated_client.get(base + "?include_videos=false").json()["detail"] == "No photos found"
        single = f"/s/{share}/photos/{scope['ids']['video']}/download"
        assert authenticated_client.head(single + "?quality=publication").status_code == 204
        with patch("viewport.api.public.AsyncS3Client.generate_presigned_url_async", new_callable=AsyncMock, return_value="https://example.test/video") as presign:
            assert authenticated_client.get(single + "?quality=publication", follow_redirects=False).status_code == 303
            assert presign.await_args.args[0] == f"{scope['prefix']}/clip.mp4"
            assert presign.await_args.kwargs["response_content_disposition"] == 'attachment; filename="clip.mp4"'

    @pytest.mark.parametrize("state,expected_status", [("password", 401), ("expired", 410), ("inactive", 404)])
    def test_estimate_and_download_share_access_checks(self, authenticated_client, gallery_id_fixture, sync_engine, state, expected_status):
        from uuid import UUID

        from sqlalchemy.orm import Session

        from tests.download_helpers import seed_download_scope
        from viewport.models.sharelink import ShareLink

        scope = seed_download_scope(sync_engine, gallery_id_fixture)
        payload = {"password": "client-pass"} if state == "password" else {}
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json=payload).json()["id"]
        with Session(sync_engine) as db:
            link = db.get(ShareLink, UUID(share))
            if state == "expired":
                link.expires_at = (datetime.now(UTC) - timedelta(days=1)).replace(tzinfo=None)
            elif state == "inactive":
                link.is_active = False
            db.commit()
        for url in (f"/s/{share}/download/all", f"/s/{share}/photos/{scope['ids']['first']}/download"):
            assert authenticated_client.get(url + "/estimate").status_code == expected_status
            assert authenticated_client.head(url).status_code == expected_status
            assert authenticated_client.get(url, follow_redirects=False).status_code == expected_status
        if state == "password":
            assert authenticated_client.post(f"/s/{share}/unlock", json={"password": "client-pass"}).status_code == 204
            assert authenticated_client.get(f"/s/{share}/download/all/estimate").status_code == 200
            assert authenticated_client.head(f"/s/{share}/download/all?quality=publication").status_code == 204

    @pytest.mark.parametrize("query", ["quality=unknown", "include_videos=unknown"])
    def test_invalid_public_download_options_rejected(self, authenticated_client, gallery_id_fixture, query):
        share = authenticated_client.post(f"/galleries/{gallery_id_fixture}/share-links", json={}).json()["id"]
        url = f"/s/{share}/download/all"
        assert authenticated_client.head(url + "?" + query).status_code == 422
        assert authenticated_client.get(url + "?" + query).status_code == 422
        if query.startswith("include"):
            assert authenticated_client.get(url + "/estimate?" + query).status_code == 422
