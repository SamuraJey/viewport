import asyncio
import json
from base64 import b64decode
from datetime import datetime, timedelta
from threading import Event
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import pytest
from httpx2 import ASGITransport, AsyncClient
from kombu.exceptions import OperationalError
from redis import Redis
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker

from viewport.background_tasks import reconcile_successful_uploads_task
from viewport.models.db import get_db
from viewport.models.gallery import Gallery, Photo, PhotoUploadStatus
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.s3_service import AsyncS3Client
from viewport.services import upload_dispatch


def _files(count: int = 1) -> list[dict]:
    return [{"filename": f"upload-{i}.jpg", "file_size": 256, "content_type": "image/jpeg", "client_upload_id": str(uuid4())} for i in range(count)]


@pytest.mark.asyncio
async def test_stalled_signing_does_not_block_confirmation(auth_token, gallery_id_fixture, app_client, async_engine, monkeypatch):
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)

    async def request_session():
        async with sessions() as session:
            yield session

    monkeypatch.setitem(app_client.app.dependency_overrides, get_db, request_session)
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    transport = ASGITransport(app=app_client.app)
    async with AsyncClient(transport=transport, base_url="http://testserver", headers={"Authorization": f"Bearer {auth_token}"}) as client:
        file = _files()[0]
        initial = await client.post(f"{prefix}/batch-presigned", json={"files": [file]})
        photo_id = initial.json()["items"][0]["photo_id"]
        signing, resume = Event(), Event()
        original = AsyncS3Client.generate_presigned_put

        def stalled(self, **kwargs):
            assert async_engine.sync_engine.pool.checkedout() == 0
            signing.set()
            assert resume.wait(5)
            return original(self, **kwargs)

        monkeypatch.setattr(AsyncS3Client, "generate_presigned_put", stalled)
        replay = asyncio.create_task(client.post(f"{prefix}/batch-presigned", json={"files": [file]}))
        try:
            assert await asyncio.to_thread(signing.wait, 3)
            async with asyncio.timeout(2):
                confirm = await client.post(f"{prefix}/batch-confirm", json={"items": [{"photo_id": photo_id}]})
            assert confirm.json()["items"][0]["success"]
        finally:
            resume.set()
            response = await replay
        item = response.json()["items"][0]
        assert item["accepted"] and item["photo_id"] == photo_id and item["presigned_data"] is None


@pytest.mark.asyncio
async def test_independent_presign_can_commit_while_same_gallery_presign_holds_lock(auth_token, gallery_id_fixture, app_client, async_engine, sync_engine, monkeypatch):
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)
    first_claimed = asyncio.Event()
    resume = asyncio.Event()
    claim = GalleryRepository.claim_upload_intents
    first_file, second_file = _files(2)

    async def request_session():
        async with sessions() as session:
            yield session

    async def pause_after_claim(self, gallery_id, requests):
        result = await claim(self, gallery_id, requests)
        if any(file.filename == first_file["filename"] for file in requests.values()):
            first_claimed.set()
            await resume.wait()
        return result

    monkeypatch.setitem(app_client.app.dependency_overrides, get_db, request_session)
    monkeypatch.setattr(GalleryRepository, "claim_upload_intents", pause_after_claim)
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    transport = ASGITransport(app=app_client.app)
    async with AsyncClient(transport=transport, base_url="http://testserver", headers={"Authorization": f"Bearer {auth_token}"}) as client:
        first = asyncio.create_task(client.post(f"{prefix}/batch-presigned", json={"files": [first_file]}))
        try:
            await asyncio.wait_for(first_claimed.wait(), 3)
            second = await asyncio.wait_for(client.post(f"{prefix}/batch-presigned", json={"files": [second_file]}), 2)
            assert second.json()["items"][0]["success"]
        finally:
            resume.set()
            result = await first
        assert result.json()["items"][0]["success"]
        assert result.json()["items"][0]["photo_id"] != second.json()["items"][0]["photo_id"]
        assert _quota(sync_engine) == (0, 512)


def test_replay_metadata_is_checked_against_winner_not_first_batch_item(authenticated_client, gallery_id_fixture):
    endpoint = f"/galleries/{gallery_id_fixture}/photos/batch-presigned"
    file = _files()[0]
    photo = authenticated_client.post(endpoint, json={"files": [file]}).json()["items"][0]
    replay = authenticated_client.post(endpoint, json={"files": [{**file, "filename": "not-original.jpg"}, file, file]}).json()["items"]
    assert not replay[0]["success"]
    assert replay[1]["photo_id"] == replay[2]["photo_id"] == photo["photo_id"]


def test_signing_failure_does_not_consume_a_new_idempotency_key(authenticated_client, gallery_id_fixture, sync_engine, monkeypatch):
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    files = _files()

    def fail(*args, **kwargs):
        raise ConnectionError("signer unavailable")

    with monkeypatch.context() as patches:
        patches.setattr(AsyncS3Client, "generate_presigned_put", fail)
        failed = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": files}).json()["items"][0]
    assert not failed["success"]
    assert _quota(sync_engine) == (0, 0)
    retried = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": files}).json()["items"][0]
    assert retried["success"] and retried["presigned_data"]["url"]
    assert _quota(sync_engine) == (0, 256)


def test_keyed_nul_is_per_item_and_replay_only_never_creates(authenticated_client, gallery_id_fixture, sync_engine):
    endpoint = f"/galleries/{gallery_id_fixture}/photos/batch-presigned"
    bad, good, unknown = _files(3)
    bad["filename"] = "bad\x00.jpg"
    response = authenticated_client.post(endpoint, json={"files": [bad, good]})
    assert response.status_code == 200, response.text
    rejected, issued = response.json()["items"]
    assert not rejected["success"] and rejected["error"] and issued["success"]
    replay = authenticated_client.post(endpoint, json={"files": [good, unknown], "replay_only": True})
    known, absent = replay.json()["items"]
    assert known["photo_id"] == issued["photo_id"] and known["presigned_data"]["url"]
    assert not absent["success"] and absent["photo_id"] is None
    assert _quota(sync_engine) == (0, 256)
    with sync_engine.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM photo_upload_intents")) == 1


def _quota(sync_engine) -> tuple[int, int]:
    with sync_engine.connect() as connection:
        row = connection.execute(text("SELECT storage_used, storage_reserved FROM users")).one()
        return row.storage_used, row.storage_reserved


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_concurrent_presign_and_confirm_share_one_reservation(auth_token, gallery_id_fixture, app_client, async_engine, sync_engine, monkeypatch, cancel):
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)
    request_barrier = asyncio.Barrier(2)

    async def request_session():
        await request_barrier.wait()
        async with sessions() as session:
            yield session

    monkeypatch.setitem(app_client.app.dependency_overrides, get_db, request_session)
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    transport = ASGITransport(app=app_client.app)
    async with AsyncClient(transport=transport, base_url="http://testserver", headers={"Authorization": f"Bearer {auth_token}"}) as client:
        files = _files()
        initial, replay = await asyncio.wait_for(asyncio.gather(*(client.post(f"{prefix}/batch-presigned", json={"files": files}) for _ in range(2))), 5)
        assert initial.status_code == replay.status_code == 200
        first, second = initial.json()["items"][0], replay.json()["items"][0]
        assert first["photo_id"] == second["photo_id"]
        assert _quota(sync_engine) == (0, 256)

        assert all(urlsplit(item["presigned_data"]["url"]).path.split("/")[-1] == f"{first['photo_id']}.jpg" for item in (first, second))
        photo_id = first["photo_id"]
        responses = await asyncio.wait_for(
            asyncio.gather(
                client.post(f"{prefix}/batch-confirm", json={"items": [{"photo_id": photo_id, "success": True}]}),
                client.post(f"{prefix}/batch-confirm", json={"items": [{"photo_id": photo_id, "success": not cancel}]}),
            ),
            5,
        )
        assert [response.status_code for response in responses] == [200, 200]
        results = [response.json()["items"][0]["success"] for response in responses]
        assert results[0] == results[1]
        if not cancel:
            assert results[0]
        assert _quota(sync_engine) == (256 if results[0] else 0, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("accept", [True, False])
async def test_losing_presign_rechecks_acceptance_after_signing(auth_token, gallery_id_fixture, app_client, async_engine, monkeypatch, accept):
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)

    async def request_session():
        async with sessions() as session:
            yield session

    monkeypatch.setitem(app_client.app.dependency_overrides, get_db, request_session)
    first_sign, continue_first, second_sign, continue_second = (Event() for _ in range(4))
    original = AsyncS3Client.generate_presigned_put
    calls = 0

    def sign(self, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            first_sign.set()
            assert continue_first.wait(5)
        elif calls == 3:
            second_sign.set()
            assert continue_second.wait(5)
        return original(self, **kwargs)

    monkeypatch.setattr(AsyncS3Client, "generate_presigned_put", sign)
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    async with AsyncClient(transport=ASGITransport(app=app_client.app), base_url="http://testserver", headers={"Authorization": f"Bearer {auth_token}"}) as client:
        request = {"files": _files()}
        loser = asyncio.create_task(client.post(f"{prefix}/batch-presigned", json=request))
        try:
            assert await asyncio.to_thread(first_sign.wait, 3)
            winner = await client.post(f"{prefix}/batch-presigned", json=request)
            photo_id = winner.json()["items"][0]["photo_id"]
            continue_first.set()
            assert await asyncio.to_thread(second_sign.wait, 3)
            confirm = await client.post(f"{prefix}/batch-confirm", json={"items": [{"photo_id": photo_id, "success": accept}]})
            assert confirm.json()["items"][0]["success"] is accept
        finally:
            continue_first.set()
            continue_second.set()
            replay = await loser
        item = replay.json()["items"][0]
        assert item["success"] is accept and item["accepted"] is accept
        assert item["presigned_data"] is None


def test_dispatch_resumes_unacknowledged_microbatches_after_outage(authenticated_client, gallery_id_fixture, sync_engine, monkeypatch):
    now = upload_dispatch._now()
    monkeypatch.setattr(upload_dispatch, "_now", lambda: now)
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    presign = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": _files(21)})
    assert presign.status_code == 200
    photo_ids = {item["photo_id"] for item in presign.json()["items"]}
    delivered: list[list[str]] = []
    fail = True

    def broker(*, args, **kwargs):
        ids = [item["photo_id"] for item in args[0]]
        # Claim must commit before broker I/O; production never holds these row locks.
        with sync_engine.begin() as conn:
            conn.execute(text("SELECT id FROM photos FOR UPDATE NOWAIT"))
        if len(delivered) == 1 and fail:
            raise ConnectionError("broker unavailable")
        delivered.append(ids)

    monkeypatch.setattr(upload_dispatch.create_thumbnails_batch_task, "apply_async", broker)
    request = {"items": [{"photo_id": photo_id} for photo_id in sorted(photo_ids)]}
    confirmation = authenticated_client.post(f"{prefix}/batch-confirm", json=request)
    assert delivered == []
    assert confirmation.status_code == 200 and confirmation.json()["confirmed_count"] == 21
    now += timedelta(seconds=1)
    assert upload_dispatch.recover_upload_dispatch_task() == 10
    assert upload_dispatch.recover_upload_dispatch_task() == 0
    fail = False
    now += timedelta(seconds=6)
    assert upload_dispatch.recover_upload_dispatch_task() == 11
    assert [len(batch) for batch in delivered] == [10, 10, 1]
    assert {photo_id for batch in delivered for photo_id in batch} == photo_ids
    assert authenticated_client.post(f"{prefix}/batch-confirm", json=request).json()["confirmed_count"] == 21
    assert upload_dispatch.recover_upload_dispatch_task() == 0
    assert _quota(sync_engine) == (21 * 256, 0)


@pytest.mark.asyncio
async def test_response_precedes_publish_and_beat_cannot_reclaim_live_lease(authenticated_client, gallery_id_fixture, sync_engine, async_engine, valkey_container, monkeypatch):
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    ids = [item["photo_id"] for item in authenticated_client.post(f"{prefix}/batch-presigned", json={"files": _files(2)}).json()["items"]]
    endpoint = f"{prefix}/batch-confirm"
    assert authenticated_client.post(endpoint, json={"items": [{"photo_id": ids[0]}]}).status_code == 200
    response_sent = Event()
    publishing = Event()
    resume = Event()
    sessions = async_sessionmaker(async_engine)
    monkeypatch.setattr(upload_dispatch, "get_session_maker", lambda: sessions)
    monkeypatch.setattr("viewport.api.photo.dispatch_accepted_uploads", upload_dispatch.dispatch_accepted_uploads)
    _configure_broker(monkeypatch, valkey_container)
    publish = upload_dispatch.create_thumbnails_batch_task.apply_async

    def publisher(*, args, **kwargs):
        if args[0][0]["photo_id"] == ids[1]:
            assert response_sent.is_set()
            assert async_engine.sync_engine.pool.checkedout() == 0
            publishing.set()
            assert resume.wait(5)
        return publish(args=args, **kwargs)

    monkeypatch.setattr(upload_dispatch.create_thumbnails_batch_task, "apply_async", publisher)

    async def observe_response(scope, receive, send):
        async def observed_send(message):
            await send(message)
            if message["type"] == "http.response.body" and not message.get("more_body"):
                response_sent.set()

        await authenticated_client.app(scope, receive, observed_send)

    async def request_session():
        async with sessions() as session:
            yield session

    monkeypatch.setitem(authenticated_client.app.dependency_overrides, get_db, request_session)
    async with AsyncClient(transport=ASGITransport(app=observe_response), base_url="http://testserver", headers=dict(authenticated_client.headers)) as client:
        response = asyncio.create_task(client.post(endpoint, json={"items": [{"photo_id": ids[1]}]}))
        try:
            assert await asyncio.to_thread(publishing.wait, 4)
            with Redis.from_url(valkey_container) as broker:
                assert broker.llen("celery") == 0
                assert await asyncio.to_thread(upload_dispatch.recover_upload_dispatch_task) == 1
                assert _pop_message(broker, "celery") == ("create_thumbnails_batch", [ids[0]])
        finally:
            resume.set()
            result = await response
        assert result.json()["confirmed_count"] == 1
    with Redis.from_url(valkey_container) as broker:
        assert _pop_message(broker, "celery") == ("create_thumbnails_batch", [ids[1]])
        assert upload_dispatch.recover_upload_dispatch_task() == 0
        assert broker.llen("celery") == 0
    assert _quota(sync_engine) == (512, 0)


def test_recovery_retries_real_broker_outage_on_both_queues(authenticated_client, gallery_id_fixture, sync_engine, valkey_container, monkeypatch, caplog):
    prefix = f"/galleries/{gallery_id_fixture}/photos"
    photo_id = authenticated_client.post(f"{prefix}/batch-presigned", json={"files": _files()}).json()["items"][0]["photo_id"]
    now = datetime(2027, 1, 1, 12)

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.replace(tzinfo=tz)

    monkeypatch.setattr("viewport.api.photo.datetime", FrozenDateTime)
    monkeypatch.setattr(upload_dispatch, "_now", lambda: now)
    monkeypatch.setattr("viewport.api.photo.dispatch_accepted_uploads", upload_dispatch.dispatch_accepted_uploads)
    _configure_broker(monkeypatch, "redis://127.0.0.1:1/0")
    confirmation = authenticated_client.post(f"{prefix}/batch-confirm", json={"items": [{"photo_id": photo_id}]})
    assert confirmation.status_code == 200 and confirmation.json()["confirmed_count"] == 1
    assert _failed_broker_publishes(caplog) == 1
    # The multipart API has its own acceptance tests. Seed its durable output
    # to verify both real broker routes without depending on a video decoder.
    video_id = uuid4()
    with sync_engine.begin() as db:
        db.execute(
            text("""
            INSERT INTO photos (id, gallery_id, object_key, thumbnail_object_key, display_name, file_size, uploaded_at, status, media_type, upload_dispatch_at)
            VALUES (:id, :gallery, 'clip.mp4', 'clip.mp4', 'clip.mp4', 1, now(), 4, 'video', :expired_claim)
        """),
            {"id": video_id, "gallery": gallery_id_fixture, "expired_claim": now - timedelta(seconds=1)},
        )

    assert upload_dispatch.recover_upload_dispatch_task() == 0
    assert _failed_broker_publishes(caplog) == 2
    retry_at = now + timedelta(seconds=5)
    with sync_engine.connect() as db:
        deadlines = dict(db.execute(text("SELECT id, upload_dispatch_at FROM photos")).all())
        assert deadlines == {UUID(photo_id): retry_at, video_id: retry_at}

    _configure_broker(monkeypatch, valkey_container)
    now = retry_at - timedelta(microseconds=1)
    assert upload_dispatch.recover_upload_dispatch_task() == 0
    schedule = upload_dispatch.celery_app.conf.beat_schedule["recover-upload-dispatch-every-15-seconds"]
    upload_dispatch.celery_app.send_task(schedule["task"], **schedule.get("options", {}))
    now += timedelta(seconds=16)  # Simulate the normal queue being backed up.
    with Redis.from_url(valkey_container) as broker:
        raw = broker.lpop("celery")
        assert isinstance(raw, bytes)
        headers = json.loads(raw)["headers"]
        assert headers["expires"] is None
        assert upload_dispatch.celery_app.tasks[headers["task"]]() == 2
        assert _pop_message(broker, "celery") == ("create_thumbnails_batch", [photo_id])
        assert _pop_message(broker, "video") == ("process_videos_batch", [str(video_id)])
        assert upload_dispatch.recover_upload_dispatch_task() == 0


def test_lost_acknowledged_video_gets_one_automatic_republish(gallery_id_fixture, valkey_container, monkeypatch, caplog):
    gallery_id = UUID(gallery_id_fixture)
    now = upload_dispatch._now() - timedelta(hours=2)
    monkeypatch.setattr(upload_dispatch, "_now", lambda: now)
    _configure_broker(monkeypatch, valkey_container)
    initial, completed, superseded, deleted, cleaning = [uuid4() for _ in range(5)]
    photo_ids = (initial, completed, superseded, deleted, cleaning)
    other_gallery, admin_attempt = uuid4(), uuid4()
    with upload_dispatch.task_db_session() as db:
        db.add(Gallery(id=other_gallery, owner_id=db.get(Gallery, gallery_id).owner_id, name="Deleted after dispatch"))
        db.flush()
        for photo_id in photo_ids:
            key = f"{photo_id}.mp4"
            db.add(
                Photo(
                    id=photo_id,
                    gallery_id=other_gallery if photo_id == deleted else gallery_id,
                    object_key=key,
                    thumbnail_object_key=key,
                    display_name=key,
                    file_size=1,
                    media_type="video",
                    status=PhotoUploadStatus.PROCESSING,
                    upload_dispatch_at=now,
                )
            )

    assert upload_dispatch.recover_upload_dispatch_task() == 5
    with Redis.from_url(valkey_container) as broker:
        assert {_pop_message(broker, "video")[1][0] for _ in photo_ids} == {str(photo_id) for photo_id in photo_ids}
        with upload_dispatch.task_db_session() as db:
            db.get(Photo, completed).status = PhotoUploadStatus.SUCCESSFUL
            db.get(Photo, superseded).processing_attempt = admin_attempt
            db.get(Photo, cleaning).multipart_operation = "cleaning"
            db.get(Gallery, other_gallery).is_deleted = True

        now += timedelta(minutes=59)
        assert upload_dispatch.recover_upload_dispatch_task() == 0
        assert broker.llen("video") == 0

        now += timedelta(minutes=1)

        # Once the admin retry scanner has aged past the original fallback,
        # it should still handle only the superseding admin attempt.
        with upload_dispatch.task_db_session() as db:
            db.get(Photo, superseded).retry_dispatch_at = upload_dispatch._now() - timedelta(days=1)
        reconcile_successful_uploads_task.run()
        assert _pop_message(broker, "video") == ("process_videos_batch", [str(superseded)])

        # A failed fallback publish must not spend the one acknowledged rescue.
        _configure_broker(monkeypatch, "redis://127.0.0.1:1/0")
        assert upload_dispatch.recover_upload_dispatch_task() == 0
        assert _failed_broker_publishes(caplog) == 1
        _configure_broker(monkeypatch, valkey_container)
        assert upload_dispatch.recover_upload_dispatch_task() == 0
        now += timedelta(seconds=5)
        assert upload_dispatch.recover_upload_dispatch_task() == 1
        assert _pop_message(broker, "video") == ("process_videos_batch", [str(initial)])

        now += timedelta(days=1)
        assert upload_dispatch.recover_upload_dispatch_task() == 0
        assert broker.llen("video") == 0
    with upload_dispatch.task_db_session() as db:
        assert db.get(Photo, superseded).processing_attempt == admin_attempt
        assert db.get(Photo, initial).status == PhotoUploadStatus.PROCESSING


def _failed_broker_publishes(caplog) -> int:
    return sum(
        record.name == upload_dispatch.__name__ and record.message == "Upload dispatch not acknowledged by broker" and isinstance(record.exc_info[1], OperationalError)
        for record in caplog.records
        if record.exc_info is not None
    )


def _configure_broker(monkeypatch, url: str) -> None:
    config = upload_dispatch.celery_app.conf
    monkeypatch.setitem(config, "broker_url", url)
    monkeypatch.setitem(config, "broker_write_url", url)
    monkeypatch.setitem(config, "task_always_eager", False)
    # Eager tasks also acquire a producer and may have cached the default broker.
    monkeypatch.setattr(upload_dispatch.celery_app, "_pool", None)
    monkeypatch.setattr(upload_dispatch.celery_app.amqp, "_producer_pool", None)


def _pop_message(broker: Redis, queue: str) -> tuple[str, list[str]]:
    raw = broker.lpop(queue)
    assert isinstance(raw, bytes)
    message = json.loads(raw)
    work = json.loads(b64decode(message["body"]))[0][0]
    return message["headers"]["task"], [item["photo_id"] for item in work]
