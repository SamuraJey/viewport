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
from viewport.zip_metrics import ZIP_ACTIVE, ZIP_ATTEMPTS, ZIP_BYTES, ZIP_DURATION, ZIP_FILES, ZIP_OUTCOMES, ZipOutcome, ZipScope
from viewport.zip_storage import MAX_ACTIVE_ZIPS, ZipObject, ZipS3Client, get_zip_s3_client

if TYPE_CHECKING:
    from viewport.downloads import DownloadEntry


_SUBJECT_LIMIT = 2
_RETRY_AFTER_SECONDS = "5"
_COALESCE_SIZE = 64 * 1024
_MAX_COALESCE_DELAY = 0.1
_admission_lock = Lock()
_active = 0
_active_by_subject: dict[tuple[ZipScope, UUID], int] = {}


class _AdmissionError(HTTPException):
    def __init__(self, outcome: ZipOutcome, status: int, detail: str) -> None:
        super().__init__(status, detail, headers={"Retry-After": _RETRY_AFTER_SECONDS, "Cache-Control": "no-store"})
        self.outcome = outcome


def _check(subject_count: int) -> None:
    if subject_count >= _SUBJECT_LIMIT:
        raise _AdmissionError("subject_busy", 429, "Too many active ZIP downloads for this owner or share")
    if _active >= MAX_ACTIVE_ZIPS:
        raise _AdmissionError("process_busy", 503, "ZIP downloads are busy; try again shortly")


def check_zip_availability(*, scope: ZipScope, subject_id: UUID) -> None:
    """Advisory check for browser preflight; the download still acquires atomically."""
    with _admission_lock:
        _check(_active_by_subject.get((scope, subject_id), 0))


def _acquire(subject: tuple[ZipScope, UUID]) -> None:
    global _active
    with _admission_lock:
        count = _active_by_subject.get(subject, 0)
        _check(count)
        _active_by_subject[subject] = count + 1
        _active += 1


def _release(subject: tuple[ZipScope, UUID]) -> None:
    global _active
    with _admission_lock:
        if _active_by_subject[subject] == 1:
            del _active_by_subject[subject]
        else:
            _active_by_subject[subject] -= 1
        _active -= 1


class _ClientDisconnectedError(Exception):
    pass


@dataclass(slots=True)
class _Transfer:
    disconnected: bool = False
    bytes_sent: int = 0
    files_written: int = 0

    async def send(self, send: Send, message: Message) -> None:
        try:
            await send(message)
        except OSError as exc:
            self.disconnected = True
            raise _ClientDisconnectedError from exc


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

    def __init__(self, entries: Sequence["DownloadEntry"], *, scope: ZipScope, subject_id: UUID, headers: dict[str, str]) -> None:
        self.status_code = 200
        self.background: BackgroundTask | None = None
        self.subject = (scope, subject_id)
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
            raise HTTPException(504, "Timed out opening ZIP download storage") from exc
        except Exception as exc:
            raise HTTPException(502, "Could not open ZIP download storage") from exc

        prefetch: _Prefetch | None = None
        try:
            await transfer.send(send, {"type": "http.response.start", "status": self.status_code, "headers": self.raw_headers})
            archive = zipstream.ZipStream(compress_type=zipstream.ZIP_STORED, sized=False)
            coalescer = _Coalescer()
            # One CPU job per archive at a time. Keep it out of Starlette's shared limiter.
            limiter = anyio.CapacityLimiter(1)

            async def emit(chunks: Generator[bytes]) -> None:
                for chunk in chunks:
                    await transfer.send(send, {"type": "http.response.body", "body": chunk, "more_body": True})
                    transfer.bytes_sent += len(chunk)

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
        zip_scope = self.subject[0]
        ZIP_ATTEMPTS.labels(zip_scope).inc()
        try:
            _acquire(self.subject)
        except _AdmissionError as exc:
            ZIP_OUTCOMES.labels(zip_scope, exc.outcome).inc()
            raise

        gauge = ZIP_ACTIVE.labels(zip_scope)
        gauge.inc()
        started = time.monotonic()
        transfer = _Transfer()
        outcome: ZipOutcome = "error"
        error: Exception | None = None
        try:
            async with anyio.create_task_group() as tasks:

                async def watch_disconnect() -> None:
                    while (await receive())["type"] != "http.disconnect":
                        pass
                    transfer.disconnected = True
                    tasks.cancel_scope.cancel()

                tasks.start_soon(watch_disconnect)
                try:
                    client = await get_zip_s3_client(scope)
                    await self._stream(client, get_s3_settings().bucket, send, transfer, tasks)
                except _ClientDisconnectedError:
                    pass
                except Exception as exc:
                    error = exc
                else:
                    outcome = "completed"
                finally:
                    tasks.cancel_scope.cancel()
            if error is not None:
                raise error
        finally:
            if transfer.disconnected:
                outcome = "disconnect"
            _release(self.subject)
            gauge.dec()
            ZIP_BYTES.labels(zip_scope).inc(transfer.bytes_sent)
            ZIP_FILES.labels(zip_scope).inc(transfer.files_written)
            ZIP_OUTCOMES.labels(zip_scope, outcome).inc()
            ZIP_DURATION.labels(zip_scope, outcome).observe(time.monotonic() - started)

        if outcome == "completed" and self.background is not None:
            await self.background()


def build_zip_response(entries: Sequence["DownloadEntry"], *, scope: ZipScope, subject_id: UUID, headers: dict[str, str]) -> ZipResponse:
    return ZipResponse(entries, scope=scope, subject_id=subject_id, headers=headers)
