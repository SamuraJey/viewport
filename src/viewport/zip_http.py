import hashlib
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from typing import Annotated, Literal
from uuid import UUID

import anyio
from fastapi import Depends, HTTPException, Query, Request, Response
from pydantic import UUID4, TypeAdapter
from sqlalchemy.ext.asyncio import AsyncSession

from viewport.dependencies import get_zip_admission
from viewport.repositories.downloads import DownloadScope
from viewport.schemas.download import DownloadQuality
from viewport.services.auth_rate_limiter import get_auth_rate_limit_settings, hash_rate_limit_identity, resolve_client_ip
from viewport.services.zip_admission import ZipAdmission, ZipAdmissionError, ZipIdentity
from viewport.zip_metrics import ZIP_GATE, ZipOutcome, measure_zip_preparation
from viewport.zip_stream import ZipPermit, check_local_zip_capacity

ZipWaitId = Annotated[UUID4 | None, Query()]
ZipCancel = Annotated[bool, Query()]
_Stage = Literal["preflight", "download", "cancel"]
_PREPARATION_TIMEOUT = 30
_BOOL = TypeAdapter(bool)


def owner_zip_identity(owner_id: UUID) -> ZipIdentity:
    return ZipIdentity("owner", hash_rate_limit_identity("zip-owner", owner_id.hex))


def bind_zip_request(
    identity: ZipIdentity, wait_id: UUID | None, scope: DownloadScope, quality: DownloadQuality, include_videos: bool, *, public_target: tuple[UUID, UUID | None] | None = None
) -> ZipIdentity:
    if wait_id is None:
        return identity
    selected = None if scope.selected_ids is None else [photo.hex for photo in dict.fromkeys(scope.selected_ids)]
    fingerprint = _fingerprint("zip-target", scope.gallery_id.hex if scope.gallery_id else None, scope.project_id.hex if scope.project_id else None, selected, quality.value, include_videos)
    wire = fingerprint if public_target is None else _public_wire_fingerprint(*public_target, quality, include_videos)
    return replace(identity, fingerprint=fingerprint, wire_fingerprint=wire)


def _public_wire_fingerprint(share: UUID, gallery: UUID | None, quality: DownloadQuality, include_videos: bool) -> str:
    return _fingerprint("zip-wire", share.hex, gallery.hex if gallery is not None else None, quality.value, include_videos)


def _fingerprint(namespace: str, *parts: object) -> str:
    # Hash the entire ordered selection before the rate-limit helper bounds its input.
    digest = hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()
    return hash_rate_limit_identity(namespace, digest)


@asynccontextmanager
async def prepare_admitted_zip(admission: ZipPermit, identity: ZipIdentity, wait_id: UUID | None, db: AsyncSession) -> AsyncIterator[None]:
    await admission.acquire(identity, wait_id)
    timeout = None
    try:
        with measure_zip_preparation(identity.scope), anyio.fail_after(_PREPARATION_TIMEOUT) as timeout:
            yield
    except BaseException as exc:
        timed_out = isinstance(exc, TimeoutError) and timeout is not None and timeout.cancelled_caught
        outcome: ZipOutcome = "prepare_timeout" if timed_out else "cancelled" if isinstance(exc, anyio.get_cancelled_exc_class()) else "prepare_error"
        try:
            if db.in_transaction():
                # Roll back failed manifest/analytics SQL before releasing the Redis lease.
                with anyio.CancelScope(shield=True):
                    await db.rollback()
        finally:
            await admission.close(outcome)
        if timed_out:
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
    if stage == "download":
        retry = await service.download_rate_limit(scope, key)
    else:
        retry = await service.rate_limit(f"{scope}:{stage}:{key}", limit=120, window_seconds=60)
    if retry is not None:
        ZIP_GATE.labels(scope, stage, "rate_limited").inc()
        raise HTTPException(429, "Too many ZIP requests; try again shortly", headers={"Retry-After": str(retry), "Cache-Control": "no-store"})


async def _rate_ticket_attempt(
    service: ZipAdmission, scope: Literal["owner", "share"], key: str, wait_id: UUID | str, *, wire_fingerprint: Callable[[], str | None], visitor_id: str | None = None
) -> None:
    retry = await service.rate_limit(f"{scope}:ticket_attempt:{key}", limit=120, window_seconds=60)
    if retry is None:
        return
    ticket: UUID | None
    if isinstance(wait_id, UUID):
        ticket = wait_id
    else:
        try:
            ticket = UUID(wait_id)
        except ValueError:
            ticket = None
    # The reservation is only a pass through the attempt gate; normal authorization
    # and full binding are still checked before consuming it.
    if ticket is not None and ticket.version == 4 and (wire := wire_fingerprint()) is not None and await service.has_live_reservation(ticket, scope, key, visitor_id=visitor_id, wire_fingerprint=wire):
        return
    ZIP_GATE.labels(scope, "ticket_attempt", "rate_limited").inc()
    raise HTTPException(429, "Too many ZIP requests; try again shortly", headers={"Retry-After": str(retry), "Cache-Control": "no-store"})


async def rate_public_zip_estimate(request: Request, service: ZipAdmission = Depends(get_zip_admission)) -> None:
    await _rate(service, "share", _public_client(request).ip, "preflight")


async def public_zip_preflight_client(request: Request, zip_wait_id: ZipWaitId = None, zip_cancel: ZipCancel = False, service: ZipAdmission = Depends(get_zip_admission)) -> PublicZipClient:
    client = _public_client(request)
    await _rate(service, "share", client.ip, "cancel" if zip_cancel and zip_wait_id is not None else "preflight")
    return client


async def public_zip_download_client(request: Request, service: ZipAdmission = Depends(get_zip_admission)) -> PublicZipClient:
    client = _public_client(request)
    raw_ticket = request.query_params.get("zip_wait_id")
    if raw_ticket is None:
        await _rate(service, "share", client.ip, "download")
        return client

    def wire_fingerprint() -> str | None:
        params = request.query_params
        try:
            share = UUID(request.path_params["share_id"])
            gallery_id = request.path_params.get("gallery_id")
            gallery = UUID(gallery_id) if gallery_id is not None else None
            quality = DownloadQuality(params.get("quality", DownloadQuality.ORIGINAL))
            videos = _BOOL.validate_python(params.get("include_videos", True))
        except ValueError:
            return None
        return _public_wire_fingerprint(share, gallery, quality, videos)

    await _rate_ticket_attempt(service, "share", client.ip, raw_ticket, wire_fingerprint=wire_fingerprint, visitor_id=client.visitor)
    return client


async def rate_owner_zip_download(service: ZipAdmission, identity: ZipIdentity, wait_id: UUID | None) -> None:
    if wait_id is None:
        await _rate(service, "owner", identity.owner_id, "download")
    else:
        await _rate_ticket_attempt(service, "owner", identity.owner_id, wait_id, wire_fingerprint=lambda: identity.wire_fingerprint)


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
    except BaseException as exc:
        await admission.close("cancelled" if isinstance(exc, anyio.get_cancelled_exc_class()) else "error")
        raise
    finally:
        await admission.close()
