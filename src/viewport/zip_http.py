import hashlib
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from typing import Annotated, Literal
from uuid import UUID

import anyio
from fastapi import Depends, HTTPException, Query, Request, Response
from pydantic import UUID4

from viewport.dependencies import get_zip_admission
from viewport.repositories.downloads import DownloadScope
from viewport.schemas.download import DownloadQuality
from viewport.services.auth_rate_limiter import get_auth_rate_limit_settings, hash_rate_limit_identity, resolve_client_ip
from viewport.services.zip_admission import ZipAdmission, ZipAdmissionError, ZipIdentity
from viewport.zip_metrics import ZIP_GATE, ZIP_OUTCOMES, measure_zip_preparation
from viewport.zip_stream import ZipPermit, check_local_zip_capacity

ZipWaitId = Annotated[UUID4 | None, Query()]
ZipCancel = Annotated[bool, Query()]
_Stage = Literal["preflight", "download", "cancel"]
_PREPARATION_TIMEOUT = 30


def owner_zip_identity(owner_id: UUID) -> ZipIdentity:
    return ZipIdentity("owner", hash_rate_limit_identity("zip-owner", owner_id.hex))


def bind_zip_request(identity: ZipIdentity, wait_id: UUID | None, scope: DownloadScope, quality: DownloadQuality, include_videos: bool) -> ZipIdentity:
    if wait_id is None:
        return identity
    selected = None if scope.selected_ids is None else [photo.hex for photo in dict.fromkeys(scope.selected_ids)]
    parts = (scope.gallery_id.hex if scope.gallery_id else None, scope.project_id.hex if scope.project_id else None, selected, quality.value, include_videos)
    # Hash the entire ordered selection before the rate-limit helper bounds its input.
    digest = hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()
    return replace(identity, fingerprint=hash_rate_limit_identity("zip-target", digest))


@asynccontextmanager
async def prepare_admitted_zip(admission: ZipPermit, identity: ZipIdentity, wait_id: UUID | None) -> AsyncIterator[None]:
    await admission.acquire(identity, wait_id)
    timeout = None
    try:
        with measure_zip_preparation(identity.scope), anyio.fail_after(_PREPARATION_TIMEOUT) as timeout:
            yield
    except BaseException as exc:
        await admission.close()
        if isinstance(exc, TimeoutError) and timeout is not None and timeout.cancelled_caught:
            ZIP_OUTCOMES.labels(identity.scope, "prepare_timeout").inc()
            raise HTTPException(504, "Timed out preparing ZIP download", headers={"Cache-Control": "no-store"}) from exc
        raise


@dataclass(frozen=True, slots=True)
class PublicZipClient:
    ip: str
    visitor: str

    def identity(self, owner_id: UUID, share_id: UUID) -> ZipIdentity:
        return ZipIdentity("share", hash_rate_limit_identity("zip-owner", owner_id.hex), hash_rate_limit_identity("zip-share", share_id.hex), self.visitor, self.ip)


def _public_client(request: Request) -> PublicZipClient:
    try:
        address = resolve_client_ip(request, get_auth_rate_limit_settings().trusted_proxy_cidrs)
    except ValueError as exc:
        raise HTTPException(400, "Invalid forwarded client address", headers={"Cache-Control": "no-store"}) from exc
    ip = hash_rate_limit_identity("zip-ip", address)
    # Use inputs common to credentialed fetches and top-level downloads. A
    # browser blocking cookies must not lose the reservation on navigation.
    user_agent = request.headers.get("user-agent", "")[:256]
    visitor = hash_rate_limit_identity("zip-visitor", f"{ip}:{user_agent}", max_bytes=1024)
    return PublicZipClient(ip, visitor)


async def _rate(service: ZipAdmission, scope: Literal["owner", "share"], key: str, stage: _Stage) -> None:
    retry = await service.rate_limit(f"{scope}:{stage}:{key}", limit=30 if stage == "download" else 120, window_seconds=60)
    if retry is not None:
        ZIP_GATE.labels(scope, stage, "rate_limited").inc()
        raise HTTPException(429, "Too many ZIP requests; try again shortly", headers={"Retry-After": str(retry), "Cache-Control": "no-store"})


async def rate_public_zip_estimate(request: Request, service: ZipAdmission = Depends(get_zip_admission)) -> None:
    await _rate(service, "share", _public_client(request).ip, "preflight")


async def public_zip_preflight_client(request: Request, zip_wait_id: ZipWaitId = None, zip_cancel: ZipCancel = False, service: ZipAdmission = Depends(get_zip_admission)) -> PublicZipClient:
    client = _public_client(request)
    await _rate(service, "share", client.ip, "cancel" if zip_cancel and zip_wait_id is not None else "preflight")
    return client


async def public_zip_download_client(request: Request, service: ZipAdmission = Depends(get_zip_admission)) -> PublicZipClient:
    client = _public_client(request)
    await _rate(service, "share", client.ip, "download")
    return client


async def rate_owner_zip_download(service: ZipAdmission, identity: ZipIdentity) -> None:
    await _rate(service, "owner", identity.owner_id, "download")


async def zip_preflight[T](service: ZipAdmission, identity: ZipIdentity, wait_id: UUID | None, *, cancel: bool, response: Response, validate: Callable[[], Awaitable[T]]) -> T | None:
    response.headers.setdefault("Cache-Control", "no-store")
    if identity.scope == "owner":
        await _rate(service, "owner", identity.owner_id, "cancel" if cancel and wait_id is not None else "preflight")
    if cancel and wait_id is None:
        raise HTTPException(400, "zip_cancel requires zip_wait_id", headers={"Cache-Control": "no-store"})
    # Validate the authorized target before changing reservation or wait state.
    result = None if cancel else await validate()
    if wait_id is None:
        return result
    try:
        local = await service.preflight(identity, wait_id, cancel=cancel)
        if local:
            check_local_zip_capacity(identity)
    except HTTPException as exc:
        waiting = isinstance(exc, ZipAdmissionError) and exc.waiting
        ZIP_GATE.labels(identity.scope, "preflight", "waiting" if waiting else "denied").inc()
        raise
    if cancel:
        ZIP_GATE.labels(identity.scope, "preflight", "cancelled").inc()
        return None
    if local:
        response.headers["X-Zip-Queue"] = "local"
    ZIP_GATE.labels(identity.scope, "preflight", "local" if local else "reserved").inc()
    return result


async def zip_request_permit(service: ZipAdmission = Depends(get_zip_admission)) -> AsyncIterator[ZipPermit]:
    admission = ZipPermit(service)
    try:
        yield admission
    finally:
        await admission.close()
