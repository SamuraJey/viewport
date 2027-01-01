import time
from collections.abc import Generator, Sequence
from contextlib import closing
from dataclasses import dataclass
from threading import Lock
from typing import TYPE_CHECKING, cast
from uuid import UUID

import anyio
import zipstream
from fastapi import HTTPException
from starlette.background import BackgroundTask
from starlette.responses import Response
from starlette.types import Message, Receive, Scope, Send

from viewport.s3_utils import get_s3_settings
from viewport.services.zip_admission import ZipAdmission, ZipAdmissionError, ZipGroup, ZipIdentity, ZipLease
from viewport.zip_metrics import ZIP_ACTIVE, ZIP_ATTEMPTS, ZIP_BYTES, ZIP_DURATION, ZIP_FILES, ZIP_OUTCOMES, ZIP_STREAMING, ZipOutcome, ZipScope
from viewport.zip_storage import ZipObject, ZipS3Client, get_zip_s3_client

if TYPE_CHECKING:
    from viewport.downloads import DownloadEntry


_SEND_TIMEOUT = 30
_PROGRESS_TIMEOUT = 120
_LEASE_RENEW_INTERVAL = 10
_COALESCE_SIZE = 64 * 1024
_MAX_COALESCE_DELAY = 0.1
_admission_lock = Lock()
_active: dict[str, int] = {}


class _AdmissionError(HTTPException):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(status, detail, headers={"Retry-After": "5", "Cache-Control": "no-store"})


def _check_process_limits(groups: tuple[ZipGroup, ...]) -> None:
    for group in groups:
        if _active.get(group.key, 0) >= group.active_cap:
            if group.busy:
                raise _AdmissionError(503, "ZIP downloads are busy; try again shortly")
            raise _AdmissionError(429, "Too many active ZIP downloads for this requester or share")


def check_local_zip_capacity(identity: ZipIdentity) -> None:
    with _admission_lock:
        _check_process_limits(identity.groups())


class ZipPermit:
    """One request owns local and shared limits from preparation through ASGI cleanup."""

    def __init__(self, service: ZipAdmission) -> None:
        self.service = service
        self._keys: tuple[str, ...] = ()
        self.lease: ZipLease | None = None
        self._scope: ZipScope | None = None
        self._slot_started = 0.0
        self._acquired_at = 0.0

    async def acquire(self, identity: ZipIdentity, wait_id: UUID | None = None) -> None:
        self._scope = identity.scope
        ZIP_ATTEMPTS.labels(identity.scope).inc()
        groups = identity.groups()
        try:
            try:
                with _admission_lock:
                    _check_process_limits(groups)
                    self._keys = tuple(group.key for group in groups)
                    for key in self._keys:
                        _active[key] = _active.get(key, 0) + 1
                    self._slot_started = self._acquired_at = time.monotonic()
                    ZIP_ACTIVE.labels(identity.scope).inc()
            except _AdmissionError:
                # A capped worker must still reject stale tickets without redeeming a valid one.
                if wait_id is not None:
                    await self.service.validate_ticket(identity, wait_id)
                raise
            self.lease = await self.service.acquire(identity, wait_id)
        except (_AdmissionError, ZipAdmissionError) as exc:
            outcome: ZipOutcome = "subject_busy" if exc.status_code == 429 else "process_busy" if exc.status_code == 503 else "invalid_wait"
            await self.close(outcome)
            raise
        except BaseException as exc:
            await self.close("cancelled" if isinstance(exc, anyio.get_cancelled_exc_class()) else "error")
            raise

    def renewal_delay(self) -> float:
        lease = self.lease
        assert lease is not None
        return min(lease.remaining(), max(0.0, self._acquired_at + _LEASE_RENEW_INTERVAL - time.monotonic()))

    async def renew(self) -> bool:
        lease = self.lease
        assert lease is not None
        remaining = lease.remaining()
        if remaining <= 0:
            return False
        with anyio.move_on_after(remaining) as deadline:
            if not await lease.renew():
                return False
        if deadline.cancel_called or lease.remaining() <= 0:
            return False
        self._acquired_at = time.monotonic()
        return True

    async def close(self, outcome: ZipOutcome = "cancelled") -> None:
        scope, self._scope = self._scope, None
        if scope is None:
            return
        keys, self._keys = self._keys, ()
        if keys:
            with _admission_lock:
                for key in keys:
                    if _active[key] == 1:
                        del _active[key]
                    else:
                        _active[key] -= 1
                ZIP_ACTIVE.labels(scope).dec()
            ZIP_DURATION.labels(scope, outcome).observe(time.monotonic() - self._slot_started)
        ZIP_OUTCOMES.labels(scope, outcome).inc()
        lease, self.lease = self.lease, None
        if lease is not None:
            with anyio.move_on_after(2, shield=True):
                await lease.release()


class _ClientDisconnectedError(Exception):
    pass


class _ZipProgressError(RuntimeError):
    pass


class _ZipSendTimeoutError(_ZipProgressError):
    pass


@dataclass(slots=True)
class _Transfer:
    disconnected: bool = False
    final_body_sent: bool = False
    bytes_sent: int = 0
    files_written: int = 0
    started: bool = False
    last_progress: float = 0

    async def send(self, send: Send, message: Message) -> None:
        try:
            with anyio.fail_after(_SEND_TIMEOUT):
                await send(message)
        except TimeoutError as exc:
            raise _ZipSendTimeoutError("Timed out sending ZIP data") from exc
        except OSError as exc:
            self.disconnected = True
            raise _ClientDisconnectedError from exc
        if message["type"] == "http.response.start":
            self.started = True
        else:
            self.final_body_sent = not message.get("more_body", False)
            if body := message.get("body"):
                self.bytes_sent += len(body)
                self.last_progress = time.monotonic()


class _EntryData:
    """Hand zipstream exactly one input chunk per explicit writer step.

    ZIP_STORED (with sized=False) yields each chunk as-is. If the writer
    starts consuming ahead instead, fail rather than duplicate or drop data.
    """

    def __init__(self) -> None:
        self.chunk: bytes | None = None

    def __iter__(self) -> Generator[bytes]:
        while True:
            chunk, self.chunk = self.chunk, None
            if chunk is None:
                raise RuntimeError("ZIP writer requested data outside its input step")
            if not chunk:
                return
            yield chunk


class _Coalescer:
    def __init__(self) -> None:
        self.buffer = bytearray()
        self.started = 0.0

    def add(self, data: bytes) -> Generator[bytes]:
        if self.buffer and (len(self.buffer) + len(data) >= _COALESCE_SIZE or time.monotonic() - self.started >= _MAX_COALESCE_DELAY):
            yield from self.flush()
        if len(data) >= _COALESCE_SIZE:
            yield data
        else:
            if not self.buffer:
                self.started = time.monotonic()
            self.buffer.extend(data)

    def flush(self) -> Generator[bytes]:
        if self.buffer:
            data = bytes(self.buffer)
            self.buffer.clear()
            yield data


class _Prefetch:
    def __init__(self) -> None:
        self.ready = anyio.Event()
        self.obj: ZipObject | None = None
        self.error: Exception | None = None

    async def open(self, client: ZipS3Client, bucket: str, entry: "DownloadEntry") -> None:
        try:
            self.obj = await ZipObject.open(client, bucket, entry.object_key)
        except Exception as exc:
            self.error = exc
        finally:
            self.ready.set()

    async def take(self) -> ZipObject:
        await self.ready.wait()
        if self.error is not None:
            raise self.error
        assert self.obj is not None
        obj, self.obj = self.obj, None
        return obj

    def close(self) -> None:
        if self.obj is not None:
            self.obj.close()


class ZipResponse(Response):
    media_type = "application/zip"

    def __init__(self, entries: Sequence["DownloadEntry"], *, identity: ZipIdentity, admission: ZipPermit, headers: dict[str, str]) -> None:
        self.status_code = 200
        self.background: BackgroundTask | None = None
        self.identity = identity
        self.admission = admission
        self.entries = entries
        self.init_headers(headers)

    async def _stream(
        self,
        client: ZipS3Client,
        bucket: str,
        send: Send,
        transfer: _Transfer,
        tasks: anyio.abc.TaskGroup,
    ) -> None:
        entries = iter(self.entries)
        first = next(entries)
        try:
            active = await ZipObject.open(client, bucket, first.object_key)
        except TimeoutError as exc:
            raise HTTPException(504, "Timed out opening ZIP download storage", headers={"Cache-Control": "no-store"}) from exc
        except Exception as exc:
            raise HTTPException(502, "Could not open ZIP download storage", headers={"Cache-Control": "no-store"}) from exc

        prefetch: _Prefetch | None = None
        try:
            await transfer.send(send, {"type": "http.response.start", "status": self.status_code, "headers": self.raw_headers})
            ZIP_STREAMING.labels(self.identity.scope).inc()
            archive = zipstream.ZipStream(compress_type=zipstream.ZIP_STORED, sized=False)
            coalescer = _Coalescer()
            # One CPU job per archive at a time. Keep it out of Starlette's shared limiter.
            limiter = anyio.CapacityLimiter(1)

            async def emit(chunks: Generator[bytes]) -> None:
                for chunk in chunks:
                    await transfer.send(send, {"type": "http.response.body", "body": chunk, "more_body": True})

            entry = first
            while True:
                following = next(entries, None)
                if following is not None:
                    prefetch = _Prefetch()
                    tasks.start_soon(prefetch.open, client, bucket, following)

                data = _EntryData()
                archive.add(data, arcname=entry.filename, size=active.size)
                with closing(cast(Generator[bytes], archive.file())) as parts:
                    await emit(coalescer.add(next(parts)))
                    while chunk := await active.read():
                        data.chunk = chunk
                        if len(chunk) >= _COALESCE_SIZE:
                            part = await anyio.to_thread.run_sync(next, parts, limiter=limiter)
                        else:
                            part = next(parts)
                        if part is not chunk:
                            raise RuntimeError("ZIP stored writer did not yield its input chunk")
                        await emit(coalescer.add(part))
                        del chunk, part
                    data.chunk = b""
                    await emit(coalescer.add(next(parts)))
                    next(parts, None)
                transfer.files_written += 1

                if following is None:
                    break
                assert prefetch is not None
                active = await prefetch.take()
                prefetch = None
                entry = following

            with closing(cast(Generator[bytes], archive.footer())) as records:
                for record in records:
                    await emit(coalescer.add(record))
            await emit(coalescer.flush())
            await transfer.send(send, {"type": "http.response.body", "body": b"", "more_body": False})
        finally:
            # Cancel the pending GET before disposing its slot. No await between the
            # prefetched body's assignment and its producer returning to the task group.
            tasks.cancel_scope.cancel()
            try:
                active.close()
            finally:
                if prefetch is not None:
                    prefetch.close()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        zip_scope = self.identity.scope
        lease = self.admission.lease
        assert lease is not None
        streaming = ZIP_STREAMING.labels(zip_scope)
        started = time.monotonic()
        transfer = _Transfer(last_progress=started)
        outcome: ZipOutcome = "error"
        error: Exception | None = None
        try:
            async with anyio.create_task_group() as tasks:

                async def watch_disconnect() -> None:
                    while (await receive())["type"] != "http.disconnect":
                        pass
                    if not transfer.final_body_sent:
                        transfer.disconnected = True
                        tasks.cancel_scope.cancel()

                async def watch_progress() -> None:
                    nonlocal outcome, error
                    while (remaining := transfer.last_progress + _PROGRESS_TIMEOUT - time.monotonic()) > 0:
                        await anyio.sleep(remaining)
                    outcome = "no_progress"
                    error = _ZipProgressError("ZIP download stopped making progress")
                    tasks.cancel_scope.cancel()

                async def renew_lease() -> None:
                    nonlocal outcome, error
                    while True:
                        await anyio.sleep(self.admission.renewal_delay())
                        if not await self.admission.renew():
                            outcome = "lease_lost"
                            error = _ZipProgressError("ZIP download admission expired")
                            tasks.cancel_scope.cancel()
                            return

                tasks.start_soon(watch_disconnect)
                tasks.start_soon(watch_progress)
                try:
                    if self.admission.renewal_delay() == 0.0 and not await self.admission.renew():
                        outcome = "lease_lost"
                        raise _ZipProgressError("ZIP download admission expired")
                    tasks.start_soon(renew_lease)
                    client = await get_zip_s3_client(scope)
                    await self._stream(client, get_s3_settings().bucket, send, transfer, tasks)
                except _ClientDisconnectedError:
                    pass
                except _ZipSendTimeoutError as exc:
                    outcome = "send_timeout"
                    error = exc
                except Exception as exc:
                    error = exc
                else:
                    outcome = "completed"
                finally:
                    tasks.cancel_scope.cancel()
            if error is not None:
                if isinstance(error, _ZipProgressError) and not transfer.started:
                    raise HTTPException(504, str(error), headers={"Cache-Control": "no-store"}) from error
                raise error
        except anyio.get_cancelled_exc_class():
            outcome = "completed" if transfer.final_body_sent else "cancelled"
            raise
        finally:
            if transfer.disconnected:
                outcome = "disconnect"
            if transfer.started:
                streaming.dec()
            await self.admission.close(outcome)
            ZIP_BYTES.labels(zip_scope).inc(transfer.bytes_sent)
            ZIP_FILES.labels(zip_scope).inc(transfer.files_written)

        if outcome == "completed" and self.background is not None:
            await self.background()


def build_zip_response(entries: Sequence["DownloadEntry"], *, identity: ZipIdentity, admission: ZipPermit, headers: dict[str, str]) -> ZipResponse:
    return ZipResponse(entries, identity=identity, admission=admission, headers=headers)
