import asyncio
from collections.abc import AsyncIterator
from dataclasses import replace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from redis.asyncio import Redis

from viewport.services.redis_service import RedisService, RedisSettings, ZipAdmissionUnavailableError
from viewport.services.zip_admission import ZipAdmission, ZipAdmissionError, ZipIdentity, ZipLease, _Limits


def owner(name: str) -> ZipIdentity:
    return ZipIdentity("owner", name)


def public(name: str, *, share: str | None = None, ip: str | None = None, visitor: str | None = None, content: str | None = None) -> ZipIdentity:
    return ZipIdentity("share", content or name, share or name, visitor or name, ip or name)


@pytest.fixture
async def workers(valkey_container: str) -> AsyncIterator[list[RedisService]]:
    clients = [await RedisService.create(RedisSettings(redis_url=valkey_container)) for _ in range(3)]
    assert all(client.is_available for client in clients)
    try:
        yield clients
    finally:
        await asyncio.gather(*(client.close() for client in clients))


@pytest.fixture
def valkey_workers(valkey_container: str, workers: list[RedisService]) -> tuple[str, list[RedisService]]:
    return valkey_container, workers


async def test_atomic_workers_reserve_two_owner_slots(workers: list[RedisService]) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    services = [ZipAdmission(client, namespace=key) for client in workers]
    start = asyncio.Event()

    async def attempt(i: int, identity: ZipIdentity) -> ZipLease | ZipAdmissionError:
        await start.wait()
        try:
            return await services[i % len(services)].acquire(identity)
        except ZipAdmissionError as exc:
            return exc

    tasks = [asyncio.create_task(attempt(i, public(str(i)))) for i in range(18)]
    start.set()
    results = await asyncio.gather(*tasks)
    leases = [result for result in results if isinstance(result, ZipLease)]
    assert len(leases) == 6
    assert all(result.status_code == 503 for result in results if isinstance(result, ZipAdmissionError))
    try:
        leases += [await services[i].acquire(owner(str(i))) for i in range(2)]
        with pytest.raises(ZipAdmissionError) as blocked:
            await services[2].acquire(owner("third"))
        assert blocked.value.status_code == 503
    finally:
        await asyncio.gather(*(lease.release() for lease in leases))
    await (await services[2].acquire(owner("third"))).release()


async def test_group_limits_include_rotated_cookies_and_content_owner(workers: list[RedisService]) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    a, b, c = [ZipAdmission(client, namespace=key) for client in workers]
    leases = [await a.acquire(public("first", share="shared", ip="nat", visitor="visitor", content="content"))]
    try:

        async def blocked(identity: ZipIdentity) -> None:
            with pytest.raises(ZipAdmissionError) as exc:
                await b.acquire(identity)
            assert exc.value.status_code == 429

        await blocked(public("cookie-rotated", share="shared", ip="nat", content="content"))
        await blocked(public("visitor-rotated-share", visitor="visitor"))
        leases.append(await b.acquire(public("second", share="shared", content="content")))
        await blocked(public("share-third", share="shared", content="content"))
        leases.append(await c.acquire(public("third", content="content")))
        await blocked(public("content-fourth", content="content"))
        leases.append(await b.acquire(public("nat-second", ip="nat")))
        leases.append(await c.acquire(public("nat-third", ip="nat")))
        await blocked(public("nat-fourth", ip="nat"))
    finally:
        await asyncio.gather(*(lease.release() for lease in leases))


async def test_eligible_waiter_cannot_be_bypassed_after_cross_worker_release(workers: list[RedisService]) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    a, b, c = [ZipAdmission(client, namespace=key) for client in workers]
    same = public("first", ip="nat", share="same")
    current = await a.acquire(same)
    first, second = uuid4(), uuid4()
    older = public("older", ip="nat", share="same")

    async def queued(service: ZipAdmission, identity: ZipIdentity, ticket: UUID) -> None:
        with pytest.raises(ZipAdmissionError) as exc:
            await service.preflight(identity, ticket)
        assert exc.value.waiting and exc.value.headers["X-Zip-Queue"] == "waiting"

    await queued(b, older, first)
    # Rotation cannot overflow the per-IP/share queue and is not told to poll.
    with pytest.raises(ZipAdmissionError) as full:
        await c.preflight(public("rotated", ip="nat", share="same"), second)
    assert full.value.status_code == 429 and not full.value.waiting
    with pytest.raises(ZipAdmissionError) as wrong_cancel:
        await c.preflight(public("rotated"), first, cancel=True)
    assert wrong_cancel.value.status_code == 409
    # That saturated group does not block independent traffic.
    await (await c.acquire(public("other"))).release()
    await current.release()
    with pytest.raises(ZipAdmissionError) as bypass:
        await c.acquire(public("direct", ip="nat", share="same"))
    assert bypass.value.status_code == 429 and not bypass.value.waiting
    await b.preflight(older, first)
    with pytest.raises(ZipAdmissionError) as mismatched:
        await c.acquire(public("different"), first)
    assert mismatched.value.status_code == 409

    async def redeem(service: ZipAdmission) -> ZipLease | ZipAdmissionError:
        try:
            return await service.acquire(older, first)
        except ZipAdmissionError as exc:
            return exc

    results = await asyncio.gather(*(redeem(service) for service in (a, b, c)))
    assert sum(isinstance(result, ZipLease) for result in results) == 1
    for result in results:
        if isinstance(result, ZipLease):
            await result.release()
        else:
            assert result.status_code == 409
    with pytest.raises(ZipAdmissionError) as replay:
        await a.preflight(older, first)
    assert replay.value.status_code == 409
    assert not await b.preflight(older, first, cancel=True)


_ledger_modes = pytest.mark.parametrize("admission", [False, True], ids=["local", "valkey"], indirect=True)


@_ledger_modes
async def test_public_queue_cannot_fill_owner_queue(admission: ZipAdmission) -> None:
    active = [await admission.acquire(public(f"active-{i}")) for i in range(6)]
    active += [await admission.acquire(owner(f"active-owner-{i}")) for i in range(2)]
    try:
        for i in range(48):
            with pytest.raises(ZipAdmissionError) as exc:
                await admission.preflight(public(f"waiter-{i}"), uuid4())
            assert exc.value.waiting
        with pytest.raises(ZipAdmissionError) as full:
            await admission.preflight(public("extra-public"), uuid4())
        assert not full.value.waiting
        owner_id, waiter = owner("waiting-owner"), uuid4()
        with pytest.raises(ZipAdmissionError) as exc:
            await admission.preflight(owner_id, waiter)
        assert exc.value.waiting
        await active.pop().release()
        assert not await admission.preflight(owner_id, waiter)
        await (await admission.acquire(owner_id, waiter)).release()
    finally:
        await asyncio.gather(*(lease.release() for lease in active))


async def test_local_expiry_renewal_and_cancellation() -> None:
    now = [0.0]
    service = ZipAdmission(clock=lambda: now[0])
    identity = owner("a")
    first, second, expired = uuid4(), uuid4(), uuid4()
    await service.preflight(identity, expired)
    now[0] = 15.0
    with pytest.raises(ZipAdmissionError) as exc:
        await service.acquire(identity, expired)
    assert exc.value.status_code == 409
    await service.preflight(identity, first)
    await service.preflight(identity, second)
    await service.preflight(identity, second, cancel=True)
    lease = await service.acquire(identity, first)
    now[0] = 65.0
    assert await lease.renew()
    now[0] = 118.0
    other = await service.acquire(identity)
    with pytest.raises(ZipAdmissionError):
        await service.acquire(identity)
    now[0] = 126.0
    assert not await lease.renew()
    await (await service.acquire(identity)).release()
    await other.release()


async def test_real_valkey_expiry_and_renewal(valkey_workers: tuple[str, list[RedisService]]) -> None:
    url, workers = valkey_workers
    key = f"test:zip:{{{uuid4().hex}}}"
    a, b = [ZipAdmission(client, namespace=key, limits=_Limits(lease_ms=1000, reservation_ms=80)) for client in workers[:2]]
    identity = public("a")
    ticket = uuid4()
    await a.preflight(identity, ticket)
    # Wait on Valkey's actual key TTL, not timing assumptions about an asyncio sleep.
    async with Redis.from_url(url) as observer:
        async with asyncio.timeout(3):
            while await observer.exists(key):
                await asyncio.sleep(0.01)
        with pytest.raises(ZipAdmissionError) as expired:
            await b.acquire(identity, ticket)
        assert expired.value.status_code == 409
        lease = await a.acquire(identity)
        renewed_before = await observer.pttl(key)
        async with asyncio.timeout(3):
            while await observer.pttl(key) > renewed_before - 100:
                await asyncio.sleep(0.01)
        assert await lease.renew()
        assert await observer.pttl(key) > renewed_before - 100
        async with asyncio.timeout(3):
            while await observer.exists(key):
                await asyncio.sleep(0.01)
        assert not await lease.renew()
        await (await b.acquire(identity)).release()


async def test_degraded_local_advisory_does_not_redeem_explicit_id(monkeypatch: pytest.MonkeyPatch) -> None:
    redis = RedisService(None, None, available=False)
    service = ZipAdmission(redis)
    identity, ticket = public("a"), uuid4()
    assert await service.preflight(identity, ticket)
    with pytest.raises(ZipAdmissionError) as explicit:
        await service.acquire(identity, ticket)
    assert explicit.value.status_code == 503 and not explicit.value.waiting
    local = await service.acquire(identity)
    try:
        # Simulate recovery while a local-only lease still holds this process slot.
        transition = AsyncMock(return_value="ok")
        monkeypatch.setattr(redis, "zip_admission_transition", transition)
        with pytest.raises(ZipAdmissionError) as local_cap:
            await service.acquire(identity)
        assert local_cap.value.status_code == 429
        assert transition.await_count == 0
    finally:
        await local.release()
    await (await service.acquire(identity)).release()
    monkeypatch.setattr(redis, "zip_admission_transition", AsyncMock(side_effect=ZipAdmissionUnavailableError()))
    with pytest.raises(ZipAdmissionError) as ambiguous:
        await service.acquire(identity)
    assert ambiguous.value.status_code == 503
    with pytest.raises(ZipAdmissionError) as no_advisory:
        await service.preflight(identity, ticket)
    assert no_advisory.value.status_code == 503


async def test_redis_outage_cannot_extend_confirmed_lease_or_downgrade_known_ticket(monkeypatch: pytest.MonkeyPatch) -> None:
    now = [0.0]
    redis = RedisService(None, None, available=False)
    service = ZipAdmission(redis, clock=lambda: now[0])
    identity, ticket = public("a"), uuid4()
    monkeypatch.setattr(redis, "zip_admission_transition", AsyncMock(return_value="ok"))
    assert not await service.preflight(identity, ticket)
    lease = await service.acquire(identity, ticket)
    now[0] = 30.0
    assert await lease.renew()
    monkeypatch.setattr(redis, "zip_admission_transition", AsyncMock(side_effect=ZipAdmissionUnavailableError(confirmed_outage=True)))
    with pytest.raises(ZipAdmissionError, match="busy"):
        await service.preflight(identity, ticket)
    now[0] = 89.0
    assert await lease.renew()
    now[0] = 90.0
    assert not await lease.renew()
    await lease.release()


@pytest_asyncio.fixture
async def admission(request: pytest.FixtureRequest) -> AsyncIterator[ZipAdmission]:
    if not request.param:
        yield ZipAdmission()
        return
    url = request.getfixturevalue("valkey_container")
    redis = await RedisService.create(RedisSettings(redis_url=url))
    assert redis.is_available
    try:
        yield ZipAdmission(redis, namespace=f"test:zip:{{{uuid4().hex}}}")
    finally:
        await redis.close()


@_ledger_modes
async def test_cancel_before_preflight_tombstones_uuid(admission: ZipAdmission) -> None:
    identity, ticket = owner("a"), uuid4()
    assert not await admission.preflight(identity, ticket, cancel=True)
    assert not await admission.preflight(identity, ticket, cancel=True)
    with pytest.raises(ZipAdmissionError) as delayed:
        await admission.preflight(identity, ticket)
    assert delayed.value.status_code == 409
    with pytest.raises(ZipAdmissionError) as redeem:
        await admission.acquire(identity, ticket)
    assert redeem.value.status_code == 409


async def test_cross_worker_cancel_blocks_late_preflight_and_frees_existing_reservation(workers: list[RedisService]) -> None:
    namespace = f"test:zip:{{{uuid4().hex}}}"
    first, other = [ZipAdmission(client, namespace=namespace) for client in workers[:2]]
    identity = public("a")
    for reserved in (False, True):
        ticket = uuid4()
        if reserved:
            await first.preflight(identity, ticket)
        assert not await other.preflight(identity, ticket, cancel=True)
        with pytest.raises(ZipAdmissionError) as stale:
            await first.preflight(identity, ticket)
        assert stale.value.status_code == 409
        await (await first.acquire(identity)).release()


@_ledger_modes
async def test_ticket_fingerprint_matches_options_but_does_not_change_caps(admission: ZipAdmission) -> None:
    identity = replace(public("a"), fingerprint="first")
    changed = replace(identity, fingerprint="different")
    ticket = uuid4()
    assert not await admission.preflight(identity, ticket)
    for cancel in (False, True):
        with pytest.raises(ZipAdmissionError) as mismatch:
            await admission.preflight(changed, ticket, cancel=cancel)
        assert mismatch.value.status_code == 409
    with pytest.raises(ZipAdmissionError) as mismatch:
        await admission.acquire(changed, ticket)
    assert mismatch.value.status_code == 409
    lease = await admission.acquire(identity, ticket)
    try:
        with pytest.raises(ZipAdmissionError) as full:
            await admission.acquire(changed)
        assert full.value.status_code == 429
    finally:
        await lease.release()


async def test_local_handoff_refreshes_once_and_expired_uuid_cannot_restart() -> None:
    now = [0.0]
    ledger = ZipAdmission(clock=lambda: now[0])
    identity, ticket = owner("owner"), uuid4()
    await ledger.preflight(identity, ticket)
    now[0] = 14
    await ledger.preflight(identity, ticket)
    now[0] = 20
    await ledger.preflight(identity, ticket)
    now[0] = 29
    with pytest.raises(ZipAdmissionError) as expired:
        await ledger.preflight(identity, ticket)
    assert expired.value.status_code == 409


@pytest.mark.parametrize("full", [False, True], ids=["promote", "reject"])
async def test_local_fallback_joins_shared_ledger_on_heartbeat(workers: list[RedisService], monkeypatch: pytest.MonkeyPatch, full: bool) -> None:
    namespace = f"test:zip:{{{uuid4().hex}}}"
    first, other = [ZipAdmission(client, namespace=namespace) for client in workers[:2]]
    identity = public("a")
    with monkeypatch.context() as outage:
        outage.setattr(workers[0], "zip_admission_transition", AsyncMock(side_effect=ZipAdmissionUnavailableError(confirmed_outage=True)))
        lease = await first.acquire(identity)
        assert await lease.renew()
    blocker = await other.acquire(identity) if full else None
    try:
        assert await lease.renew() is not full
        if not full:
            assert await lease.renew()
            with pytest.raises(ZipAdmissionError) as shared_cap:
                await other.acquire(identity)
            assert shared_cap.value.status_code == 429
    finally:
        await lease.release()
        if blocker is not None:
            await blocker.release()
    await (await other.acquire(identity)).release()


async def test_ambiguous_promotion_stops_stream_and_undeliverable_cancel_is_not_success(monkeypatch: pytest.MonkeyPatch) -> None:
    redis = RedisService(None, None, available=False)
    admission = ZipAdmission(redis)
    identity = public("a")
    with pytest.raises(ZipAdmissionError) as cancel:
        await admission.preflight(identity, uuid4(), cancel=True)
    assert cancel.value.status_code == 503
    lease = await admission.acquire(identity)
    monkeypatch.setattr(redis, "zip_admission_transition", AsyncMock(side_effect=ZipAdmissionUnavailableError()))
    try:
        assert not await lease.renew()
    finally:
        await lease.release()


async def test_rate_attempts_share_valkey_window(workers: list[RedisService]) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    services = [ZipAdmission(client, namespace=key) for client in workers]
    results = await asyncio.gather(*(service.rate_limit("same-principal", limit=1, window_seconds=60) for service in services))
    assert sum(result is None for result in results) == 1
    assert all(1 <= result <= 60 for result in results if result is not None)
