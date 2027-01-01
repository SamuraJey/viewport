import asyncio
import io
import time
import zipfile
from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

import pytest
from botocore.exceptions import ReadTimeoutError, ResponseStreamingError
from fastapi import HTTPException
from prometheus_client import REGISTRY
from starlette.background import BackgroundTask
from starlette.types import Message

from viewport import zip_stream
from viewport.downloads import DownloadEntry
from viewport.services.redis_service import RedisService, ZipAdmissionUnavailableError
from viewport.services.zip_admission import ZipAdmission, ZipIdentity, _Limits
from viewport.zip_http import prepare_admitted_zip
from viewport.zip_storage import ZipStorageError
from viewport.zip_stream import ZipPermit, ZipResponse, build_zip_response, check_local_zip_capacity


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    s3 = SimpleNamespace(get_object=AsyncMock())
    monkeypatch.setattr(zip_stream, "get_s3_settings", lambda: SimpleNamespace(bucket="bucket"))
    monkeypatch.setattr(zip_stream, "get_zip_s3_client", AsyncMock(return_value=s3))
    return s3


def _body(data: bytes) -> SimpleNamespace:
    file = io.BytesIO(data)
    return SimpleNamespace(read=AsyncMock(side_effect=file.read), close=MagicMock(side_effect=file.close))


def _response(*keys: str, subject_id: UUID | None = None, identity: ZipIdentity | None = None, lease: SimpleNamespace | None = None) -> ZipResponse:
    entries = [DownloadEntry(key, f"{key}.jpg", "image") for key in keys]
    service = SimpleNamespace(acquire=AsyncMock(return_value=lease if lease is not None else SimpleNamespace(renew=AsyncMock(return_value=True), release=AsyncMock(), remaining=lambda: 60.0)))
    return build_zip_response(entries, identity=identity or ZipIdentity("owner", str(subject_id or uuid4())), admission=ZipPermit(service), headers={})


async def _drive(response: ZipResponse, messages: list[Message], *, disconnect: asyncio.Event | None = None, on_send: Callable[[Message], Awaitable[None]] | None = None) -> None:
    disconnect = disconnect if disconnect is not None else asyncio.Event()

    async def receive() -> Message:
        await disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(message: Message) -> None:
        messages.append(message)
        if on_send is not None:
            await on_send(message)

    await response.admission.acquire(response.identity)
    try:
        await response({"type": "http"}, receive, send)
    finally:
        await response.admission.close()


def _archive(messages: list[Message]) -> zipfile.ZipFile:
    return zipfile.ZipFile(io.BytesIO(b"".join(message.get("body", b"") for message in messages)))


def _metric(name: str, **labels: str) -> float:
    return REGISTRY.get_sample_value(f"viewport_zip_{name}", labels) or 0.0


@pytest.mark.asyncio
async def test_stream_opens_first_before_headers_and_emits_archive_in_order(client: SimpleNamespace) -> None:
    first_payload = b"a" * (1024 * 1024 + 1)
    second_payload = b"next"
    first, second = _body(first_payload), _body(second_payload)
    client.get_object.side_effect = [{"Body": first}, {"Body": second}]
    response = _response("z", "a")
    messages = []
    streaming = _metric("streaming", scope="owner")

    async def sent(message: Message) -> None:
        if message["type"] == "http.response.start":
            client.get_object.assert_awaited_once_with(Bucket="bucket", Key="z")
            first.read.assert_not_awaited()
            assert _metric("streaming", scope="owner") == streaming
        else:
            assert _metric("streaming", scope="owner") == streaming + 1

    before = _metric("outcomes_total", scope="owner", outcome="completed")
    await _drive(response, messages, on_send=sent)
    with _archive(messages) as archive:
        assert archive.namelist() == ["z.jpg", "a.jpg"]
        assert archive.read("z.jpg") == first_payload
        assert archive.read("a.jpg") == second_payload
    for body in (first, second):
        body.close.assert_called_once_with()
    assert _metric("outcomes_total", scope="owner", outcome="completed") == before + 1
    assert _metric("streaming", scope="owner") == streaming


@pytest.mark.asyncio
@pytest.mark.parametrize("final_send_fails", [False, True])
async def test_late_disconnect_preserves_outcome_of_final_send(client: SimpleNamespace, final_send_fails: bool) -> None:
    client.get_object.return_value = {"Body": _body(b"payload")}
    response = _response("file")
    background = AsyncMock()
    response.background = BackgroundTask(background)
    receiving = asyncio.Event()
    final_send_attempted = False
    disconnect_returned = False

    async def receive() -> Message:
        nonlocal disconnect_returned
        receiving.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            assert final_send_attempted
            disconnect_returned = True
            return {"type": "http.disconnect"}
        raise AssertionError("receive unexpectedly resumed")

    async def send(message: Message) -> None:
        nonlocal final_send_attempted
        if message.get("more_body") is False:
            await receiving.wait()
            final_send_attempted = True
            if final_send_fails:
                raise OSError("connection closed")

    completed = _metric("outcomes_total", scope="owner", outcome="completed")
    disconnected = _metric("outcomes_total", scope="owner", outcome="disconnect")
    await response.admission.acquire(response.identity)
    await response({"type": "http"}, receive, send)

    assert disconnect_returned
    assert _metric("outcomes_total", scope="owner", outcome="completed") == completed + (not final_send_fails)
    assert _metric("outcomes_total", scope="owner", outcome="disconnect") == disconnected + final_send_fails
    if final_send_fails:
        background.assert_not_awaited()
    else:
        background.assert_awaited_once_with()


@pytest.mark.asyncio
@pytest.mark.parametrize(("failure", "status_code"), [(OSError("storage offline"), 502), (TimeoutError(), 504)])
async def test_first_get_failure_has_no_success_headers_and_releases_slot(client: SimpleNamespace, failure: Exception, status_code: int) -> None:
    client.get_object.side_effect = failure
    subject = uuid4()
    messages = []
    for _ in range(3):
        with pytest.raises(HTTPException) as raised:
            await _drive(_response("first", subject_id=subject), messages)
        assert raised.value.status_code == status_code
        assert raised.value.headers == {"Cache-Control": "no-store"}
    assert messages == []


@pytest.mark.asyncio
@pytest.mark.parametrize("cancelled", [False, True])
async def test_permit_records_one_terminal_outcome_when_preparation_does_not_stream(cancelled: bool) -> None:
    response = _response("file")
    permit = response.admission
    preparing = asyncio.Event()
    fallback = _metric("outcomes_total", scope="owner", outcome="cancelled")
    failures = _metric("outcomes_total", scope="owner", outcome="prepare_error")
    active = _metric("active", scope="owner")

    async def prepare() -> None:
        try:
            async with prepare_admitted_zip(permit, response.identity, None, MagicMock(in_transaction=lambda: False)):
                preparing.set()
                if cancelled:
                    await asyncio.Future()
                raise HTTPException(409, "Publication files are not ready")
        finally:
            await permit.close()

    if cancelled:
        task = asyncio.create_task(prepare())
        async with asyncio.timeout(2):
            await preparing.wait()
            assert _metric("active", scope="owner") == active + 1
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
    else:
        with pytest.raises(HTTPException) as failure:
            await prepare()
        assert failure.value.status_code == 409
    assert _metric("active", scope="owner") == active
    assert _metric("outcomes_total", scope="owner", outcome="prepare_error") == failures + (not cancelled)
    assert _metric("outcomes_total", scope="owner", outcome="cancelled") == fallback + cancelled


@pytest.mark.asyncio
async def test_disconnect_cancels_a_blocked_read_and_closes_prefetch(client: SimpleNamespace) -> None:
    reading, prefetched, disconnect, read_exited = asyncio.Event(), asyncio.Event(), asyncio.Event(), asyncio.Event()
    first, second = _body(b""), _body(b"next")

    async def read(_size: int) -> bytes:
        reading.set()
        try:
            await asyncio.Future()
        finally:
            read_exited.set()
        raise AssertionError("blocked read was not cancelled")

    async def get_object(*, Bucket: str, Key: str) -> dict[str, SimpleNamespace]:
        if Key == "second":
            prefetched.set()
            return {"Body": second}
        assert Key == "first"
        return {"Body": first}

    first.read.side_effect = read

    def close() -> None:
        assert read_exited.is_set(), "body closed concurrently with read"

    first.close.side_effect = close
    client.get_object.side_effect = get_object
    before = _metric("outcomes_total", scope="owner", outcome="disconnect")
    messages = []
    task = asyncio.create_task(_drive(_response("first", "second", "third"), messages, disconnect=disconnect))
    try:
        async with asyncio.timeout(2):
            await reading.wait()
            await prefetched.wait()
            second.read.assert_not_awaited()
            assert client.get_object.await_count == 2
            disconnect.set()
            await task
    finally:
        disconnect.set()
        await asyncio.gather(task, return_exceptions=True)

    first.close.assert_called_once_with()
    second.close.assert_called_once_with()
    assert not any(message.get("more_body") is False for message in messages)
    assert _metric("outcomes_total", scope="owner", outcome="disconnect") == before + 1


@pytest.mark.asyncio
async def test_subject_admission_is_atomic_and_released_after_disconnect(client: SimpleNamespace) -> None:
    subject = uuid4()
    get_started = asyncio.Event()
    all_gets_started = asyncio.Event()
    first_disconnect, second_disconnect = asyncio.Event(), asyncio.Event()

    async def get_object(**_kwargs: str) -> None:
        if get_started.is_set():
            all_gets_started.set()
        get_started.set()
        await asyncio.Future()
        raise AssertionError("blocked GET was not cancelled")

    client.get_object.side_effect = get_object
    tasks = [asyncio.create_task(_drive(_response("file", subject_id=subject), [], disconnect=event)) for event in (first_disconnect, second_disconnect)]
    try:
        async with asyncio.timeout(2):
            await all_gets_started.wait()
            with pytest.raises(HTTPException) as advisory:
                check_local_zip_capacity(ZipIdentity("owner", str(subject)))
            assert advisory.value.status_code == 429
            with pytest.raises(HTTPException) as raised:
                await _drive(_response("file", subject_id=subject), [])
            assert raised.value.status_code == 429
            assert raised.value.headers == {"Retry-After": "5", "Cache-Control": "no-store"}
            first_disconnect.set()
            await tasks[0]
            check_local_zip_capacity(ZipIdentity("owner", str(subject)))
    finally:
        first_disconnect.set()
        second_disconnect.set()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_process_admission_rejects_distinct_subject_and_does_not_open_storage(client: SimpleNamespace) -> None:
    started = asyncio.Event()
    disconnect = asyncio.Event()
    opened = 0

    async def get_object(**_kwargs: str) -> None:
        nonlocal opened
        opened += 1
        if opened == 8:
            started.set()
        await asyncio.Future()

    client.get_object.side_effect = get_object
    tasks = [asyncio.create_task(_drive(_response("file"), [], disconnect=disconnect)) for _ in range(8)]
    try:
        async with asyncio.timeout(2):
            await started.wait()
            with pytest.raises(HTTPException) as raised:
                await _drive(_response("file"), [])
            assert raised.value.status_code == 503
            assert raised.value.headers == {"Retry-After": "5", "Cache-Control": "no-store"}
            assert opened == 8
    finally:
        disconnect.set()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_public_zips_leave_two_process_slots_for_owners(client: SimpleNamespace) -> None:
    public = [ZipIdentity("share", f"owner-{i}", f"share-{i}", f"visitor-{i}", f"ip-{i}") for i in range(7)]
    service = SimpleNamespace(acquire=AsyncMock(return_value=SimpleNamespace(release=AsyncMock())))
    admissions = [ZipPermit(service) for _ in range(9)]
    try:
        for admission, identity in zip(admissions[:6], public[:6], strict=True):
            await admission.acquire(identity)
        with pytest.raises(HTTPException) as rejected:
            await admissions[6].acquire(public[6])
        assert rejected.value.status_code == 503
        for admission in admissions[7:]:
            await admission.acquire(ZipIdentity("owner", str(uuid4())))
    finally:
        for admission in admissions:
            await admission.close()


@pytest.mark.asyncio
async def test_lease_lost_during_preparation_never_starts_stream(client: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    release = AsyncMock()
    lease = SimpleNamespace(renew=AsyncMock(return_value=False), release=release, remaining=lambda: 60.0)
    monkeypatch.setattr(zip_stream, "_LEASE_RENEW_INTERVAL", 0)
    before = _metric("outcomes_total", scope="owner", outcome="lease_lost")
    with pytest.raises(HTTPException) as rejected:
        await _drive(_response("file", lease=lease), [])
    assert rejected.value.status_code == 504
    client.get_object.assert_not_awaited()
    release.assert_awaited_once_with()
    assert _metric("outcomes_total", scope="owner", outcome="lease_lost") == before + 1


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["transient", "recover", "stall"])
async def test_stream_lease_deadline_bounds_renewal(client: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, mode: str) -> None:
    redis = RedisService(None, None, available=False)
    offset = 0.0
    service = ZipAdmission(redis, clock=lambda: time.monotonic() + offset, limits=_Limits(lease_ms=100 if mode == "stall" else 60_000))
    renewals = 0
    renewal_started = asyncio.Event()
    read_started = asyncio.Event()
    renewed = asyncio.Event()
    finish_read = asyncio.Event()

    async def transition(_keys, op, *_args):
        nonlocal offset, renewals
        if op != "renew":
            return "ok"
        renewals += 1
        renewal_started.set()
        if mode == "stall":
            await asyncio.Future()
        if renewals == 1:
            if mode == "transient":
                assert response.admission.lease is not None
                offset += response.admission.lease.remaining() - 0.2
            raise ZipAdmissionUnavailableError()
        renewed.set()
        return "ok"

    monkeypatch.setattr(redis, "zip_admission_transition", transition)
    monkeypatch.setattr(zip_stream, "_LEASE_RENEW_INTERVAL", 0.025 if mode == "stall" else 0.5)
    body = _body(b"")

    async def read(_amount):
        read_started.set()
        await finish_read.wait()
        return b""

    body.read.side_effect = read
    client.get_object.return_value = {"Body": body}
    identity = ZipIdentity("owner", str(uuid4()))
    response = build_zip_response([DownloadEntry("file", "file.jpg", "image")], identity=identity, admission=ZipPermit(service), headers={})
    messages: list[Message] = []
    task = asyncio.create_task(_drive(response, messages))
    try:
        async with asyncio.timeout(2):
            await read_started.wait()
            await renewal_started.wait()
            if mode == "recover":
                await renewed.wait()
                finish_read.set()
                await task
                assert any(message.get("more_body") is False for message in messages)
            else:
                async with asyncio.timeout(0.35):
                    with pytest.raises(RuntimeError, match="admission expired"):
                        await task
                assert not any(message.get("more_body") is False for message in messages)
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("expired", [False, True])
async def test_first_renewal_after_preparation_respects_remaining_lease(client: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, expired: bool) -> None:
    redis = RedisService(None, None, available=False)
    offset = 0.0
    service = ZipAdmission(redis, clock=lambda: time.monotonic() + offset)
    calls = []

    async def transition(_keys, op, *_args):
        calls.append(op)
        if op == "renew":
            await asyncio.Future()
        return "ok"

    monkeypatch.setattr(redis, "zip_admission_transition", transition)
    identity = ZipIdentity("owner", str(uuid4()))
    permit = ZipPermit(service)
    response = build_zip_response([DownloadEntry("file", "file.jpg", "image")], identity=identity, admission=permit, headers={})
    await permit.acquire(identity)
    assert permit.lease is not None
    offset = permit.lease.remaining() + (1 if expired else -0.1)
    monkeypatch.setattr(zip_stream, "_LEASE_RENEW_INTERVAL", 0)

    async def receive():
        await asyncio.Future()

    try:
        async with asyncio.timeout(1):
            with pytest.raises(HTTPException) as rejected:
                await response({"type": "http"}, receive, AsyncMock())
            assert rejected.value.status_code == 504
        client.get_object.assert_not_awaited()
        assert calls == (["acquire", "release"] if expired else ["acquire", "renew", "release"])
    finally:
        await permit.close()


@pytest.mark.asyncio
async def test_stalled_send_aborts_archive_and_releases_admission(client: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(zip_stream, "_SEND_TIMEOUT", 0.02)
    body = _body(b"payload")
    client.get_object.return_value = {"Body": body}
    response = _response("file")

    async def stall(message: Message) -> None:
        if message.get("body"):
            await asyncio.Future()

    before = _metric("outcomes_total", scope="owner", outcome="send_timeout")
    messages: list[Message] = []
    with pytest.raises(RuntimeError, match="Timed out sending ZIP data"):
        await _drive(response, messages, on_send=stall)
    assert not any(message.get("more_body") is False for message in messages)
    body.close.assert_called_once_with()
    assert _metric("outcomes_total", scope="owner", outcome="send_timeout") == before + 1
    check_local_zip_capacity(response.identity)


@pytest.mark.asyncio
async def test_no_progress_aborts_blocked_read_after_headers(client: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(zip_stream, "_PROGRESS_TIMEOUT", 0.02)
    body = _body(b"")

    async def block(_size: int) -> bytes:
        await asyncio.Future()
        raise AssertionError("blocked read was not cancelled")

    body.read.side_effect = block
    client.get_object.return_value = {"Body": body}
    messages: list[Message] = []
    with pytest.raises(RuntimeError, match="stopped making progress"):
        await _drive(_response("file"), messages)
    assert [message["type"] for message in messages] == ["http.response.start"]
    body.close.assert_called_once_with()


@pytest.mark.asyncio
@pytest.mark.parametrize("content_range", ["bytes 3-5/6", "bytes 2-5/6"])
async def test_partial_read_resumes_only_verified_object_range(client: SimpleNamespace, content_range: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("viewport.zip_storage._READ_SIZE", 3)
    original, resumed = _body(b""), _body(b"def")
    original.read.side_effect = [b"abc", ReadTimeoutError(endpoint_url="s3")]
    client.get_object.side_effect = [
        {"Body": original, "ContentLength": 6, "ETag": '"etag"', "VersionId": "v1"},
        {
            "Body": resumed,
            "ContentLength": 3,
            "ContentRange": content_range,
            "ResponseMetadata": {"HTTPStatusCode": 206},
            "ETag": '"etag"',
            "VersionId": "v1",
        },
    ]
    messages = []
    if content_range == "bytes 3-5/6":
        await _drive(_response("file"), messages)
        with _archive(messages) as archive:
            assert archive.read("file.jpg") == b"abcdef"
    else:
        with pytest.raises(ZipStorageError, match="requested ZIP object range and version"):
            await _drive(_response("file"), messages)
        resumed.read.assert_not_awaited()
        assert not any(message.get("more_body") is False for message in messages)
    client.get_object.assert_awaited_with(Bucket="bucket", Key="file", Range="bytes=3-", IfMatch='"etag"', VersionId="v1")
    original.close.assert_called_once_with()
    resumed.close.assert_called_once_with()


@pytest.mark.asyncio
async def test_prefetched_connection_loss_recovers_from_offset_zero(client: SimpleNamespace) -> None:
    first, idle, resumed = _body(b"first"), _body(b""), _body(b"second")
    idle.read.side_effect = ResponseStreamingError(error="connection closed with an incomplete payload")
    client.get_object.side_effect = [
        {"Body": first, "ContentLength": 5},
        {"Body": idle, "ContentLength": 6, "ETag": '"etag"'},
        {"Body": resumed, "ContentLength": 6, "ContentRange": "bytes 0-5/6", "ETag": '"etag"', "ResponseMetadata": {"HTTPStatusCode": 206}},
    ]

    messages = []
    await _drive(_response("first", "second"), messages)
    with _archive(messages) as archive:
        assert archive.read("first.jpg") == b"first"
        assert archive.read("second.jpg") == b"second"
    client.get_object.assert_awaited_with(Bucket="bucket", Key="second", Range="bytes=0-", IfMatch='"etag"')
    idle.close.assert_called_once_with()
    resumed.close.assert_called_once_with()


@pytest.mark.asyncio
async def test_many_tiny_entries_do_not_produce_one_asgi_send_per_record(client: SimpleNamespace) -> None:
    async def get_object(**_kwargs: str) -> dict[str, SimpleNamespace]:
        return {"Body": _body(b"tiny")}

    client.get_object.side_effect = get_object
    keys = [str(i) for i in range(80)]
    messages = []
    await _drive(_response(*keys), messages)
    with _archive(messages) as archive:
        assert archive.namelist() == [f"{key}.jpg" for key in keys]
        assert all(archive.read(name) == b"tiny" for name in archive.namelist())
    assert len(messages) < len(keys) // 2
