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
        with pytest.raises(ZipAdmissionError) as rebound:
            await b.preflight(owner("other"), ticket)
        assert rebound.value.status_code == 409
        await (await b.acquire(identity, await _reserve(b, identity))).release()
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
    with pytest.raises(ZipAdmissionError) as rebound:
        await ledger.preflight(public("other"), ticket)
    assert rebound.value.status_code == 409
    await (await ledger.acquire(identity, await _reserve(ledger, identity))).release()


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


@_ledger_modes
async def test_unknown_cancel_flood_does_not_block_issued_tickets(admission: ZipAdmission, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("viewport.services.zip_admission._MAX_UNKNOWN_CANCELS", 2)
    identity = owner("a")
    reserved = uuid4()
    await admission.preflight(identity, reserved)
    early = uuid4()
    for ticket in (early, uuid4()):
        await admission.preflight(identity, ticket, cancel=True)
    with pytest.raises(ZipAdmissionError) as full:
        await admission.preflight(identity, uuid4(), cancel=True)
    assert full.value.status_code == 503
    await admission.preflight(identity, early, cancel=True)
    await (await admission.acquire(identity, reserved)).release()
    await admission.preflight(identity, reserved, cancel=True)
    fresh = uuid4()
    await admission.preflight(identity, fresh)
    await admission.preflight(identity, fresh, cancel=True)


@_ledger_modes
async def test_queue_churn_uses_only_its_principals_queue_credit(admission: ZipAdmission, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("viewport.services.zip_admission._QUEUE_ISSUE_LIMIT", 2)
    identity = public("churn")
    held = await admission.acquire(identity)
    sibling = public("different-visitor", ip=identity.download_principal())
    sibling_hold = await admission.acquire(sibling)
    cancelled, waiting = uuid4(), uuid4()
    try:
        for ticket in (cancelled, waiting):
            with pytest.raises(ZipAdmissionError) as queued:
                await admission.preflight(identity, ticket)
            assert queued.value.waiting
            if ticket == cancelled:
                await admission.preflight(identity, ticket, cancel=True)
        with pytest.raises(ZipAdmissionError) as throttled:
            await admission.preflight(sibling, uuid4())
        assert throttled.value.status_code == 429 and not throttled.value.waiting
        assert "Too many ZIP requests" in throttled.value.detail
        for caller in (owner("private"), public("unrelated")):
            await (await admission.acquire(caller, await _reserve(admission, caller))).release()
    finally:
        await sibling_hold.release()
        await held.release()
    await admission.preflight(identity, waiting)
    await (await admission.acquire(identity, waiting)).release()
    await (await admission.acquire(identity, await _reserve(admission, identity))).release()
    # Rebinding a closed UUID to a different owner, IP, or ZIP target cannot revive it.
    for ticket in (cancelled, waiting):
        for caller in (owner("other-owner"), public("other-ip"), replace(identity, fingerprint="another-target")):
            with pytest.raises(ZipAdmissionError) as replay:
                await admission.preflight(caller, ticket)
            assert replay.value.status_code == 409


async def _reserve(admission: ZipAdmission, identity: ZipIdentity) -> UUID:
    ticket = uuid4()
    await admission.preflight(identity, ticket)
    return ticket


async def test_local_closed_queue_bank_does_not_block_immediate_reservations(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("viewport.services.zip_admission._LOCAL_HISTORY_LIMIT", 2)
    admission = ZipAdmission()
    identity = public("churn")
    hold = await admission.acquire(identity)
    try:
        for _ in range(2):
            ticket = uuid4()
            with pytest.raises(ZipAdmissionError) as queued:
                await admission.preflight(identity, ticket)
            assert queued.value.waiting
            await admission.preflight(identity, ticket, cancel=True)
        with pytest.raises(ZipAdmissionError) as full:
            await admission.preflight(identity, uuid4())
        assert full.value.status_code == 503 and not full.value.waiting
        for caller in (owner("private"), public("unrelated")):
            await (await admission.acquire(caller, await _reserve(admission, caller))).release()
    finally:
        await hold.release()


@_ledger_modes
async def test_many_callers_closed_queue_history_does_not_block_new_reservations(admission: ZipAdmission) -> None:
    for caller in (public(str(index)) for index in range(5)):
        hold = await admission.acquire(caller)
        try:
            # Each IP stays below its real preflight and cancellation request budgets.
            for _ in range(103):
                ticket = uuid4()
                with pytest.raises(ZipAdmissionError) as queued:
                    await admission.preflight(caller, ticket)
                assert queued.value.waiting
                await admission.preflight(caller, ticket, cancel=True)
        finally:
            await hold.release()
    for caller in (owner("private"), public("unrelated")):
        await (await admission.acquire(caller, await _reserve(admission, caller))).release()


async def test_duplicate_known_cancel_extends_local_history_after_expiry() -> None:
    now = [0.0]
    admission = ZipAdmission(clock=lambda: now[0])
    identity = owner("a")
    ticket = await _reserve(admission, identity)
    now[0] = 100
    await admission.preflight(identity, ticket, cancel=True)
    now[0] = 121
    await (await admission.acquire(identity, await _reserve(admission, identity))).release()
    with pytest.raises(ZipAdmissionError) as replay:
        await admission.preflight(identity, ticket)
    assert replay.value.status_code == 409
    now[0] = 220
    await admission.preflight(identity, ticket)


async def test_duplicate_known_cancel_extends_shared_history(valkey_workers: tuple[str, list[RedisService]]) -> None:
    url, workers = valkey_workers
    key = f"test:zip:{{{uuid4().hex}}}"
    first, other = [ZipAdmission(worker, namespace=key) for worker in workers[:2]]
    identity = owner("a")
    ticket = await _reserve(first, identity)
    await (await first.acquire(identity, ticket)).release()
    await first.preflight(identity, ticket, cancel=True)
    async with Redis.from_url(url) as observer:
        marker = f"{key}:issued:{ticket.hex}"
        assert await observer.pexpire(marker, 100_000)
        await other.preflight(identity, ticket, cancel=True)
        assert await observer.pttl(marker) > 100_000
    with pytest.raises(ZipAdmissionError) as replay:
        await other.preflight(owner("different"), ticket)
    assert replay.value.status_code == 409


async def test_repeated_early_cancel_renews_local_tombstone() -> None:
    now = [0.0]
    admission = ZipAdmission(clock=lambda: now[0])
    identity, ticket = owner("a"), uuid4()
    await admission.preflight(identity, ticket, cancel=True)
    now[0] = 100
    await admission.preflight(identity, ticket, cancel=True)
    now[0] = 121
    with pytest.raises(ZipAdmissionError) as tombstoned:
        await admission.preflight(identity, ticket)
    assert tombstoned.value.status_code == 409
    now[0] = 220
    await admission.preflight(identity, ticket)


async def test_repeated_early_cancel_renews_shared_tombstone(valkey_workers: tuple[str, list[RedisService]]) -> None:
    url, workers = valkey_workers
    key = f"test:zip:{{{uuid4().hex}}}"
    first, other = [ZipAdmission(worker, namespace=key) for worker in workers[:2]]
    identity, ticket = owner("a"), uuid4()
    async with Redis.from_url(url) as observer:
        await first.preflight(identity, ticket, cancel=True)
        marker = f"{key}:early-cancel"
        score = await observer.zscore(marker, ticket.hex)
        assert score is not None
        await observer.zadd(marker, {ticket.hex: score - 10_000})
        await other.preflight(identity, ticket, cancel=True)
        refreshed = await observer.zscore(marker, ticket.hex)
        assert refreshed is not None and refreshed >= score


@_ledger_modes
async def test_download_budget_debits_only_successful_reservation_once(admission: ZipAdmission) -> None:
    identity = public("a")
    principal = identity.download_principal()
    for _ in range(29):
        assert await admission.download_rate_limit("share", principal) is None
    hold = await admission.acquire(identity)
    ticket = uuid4()
    try:
        for _ in range(2):
            with pytest.raises(ZipAdmissionError) as queued:
                await admission.preflight(identity, ticket)
            assert queued.value.waiting
    finally:
        await hold.release()
    await admission.preflight(identity, ticket)
    await admission.preflight(identity, ticket)
    await admission.validate_ticket(identity, ticket)
    await (await admission.acquire(identity, ticket)).release()
    retry = await admission.download_rate_limit("share", principal)
    assert retry is not None and 1 <= retry <= 60
    with pytest.raises(ZipAdmissionError) as denied:
        await admission.preflight(public("another-share", ip=principal), uuid4())
    assert denied.value.status_code == 429 and not denied.value.waiting
    assert 1 <= int(denied.value.headers["Retry-After"]) <= 60
    assert await admission.download_rate_limit("share", "another-ip") is None


@pytest.mark.parametrize("full", [False, True], ids=["slot-free", "slot-held"])
async def test_cross_worker_rate_denial_dequeues_waiter(workers: list[RedisService], full: bool) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    first, other = [ZipAdmission(worker, namespace=key) for worker in workers[:2]]
    identity, ticket = public("a"), uuid4()
    hold: ZipLease | None = await first.acquire(identity)
    try:
        with pytest.raises(ZipAdmissionError) as waiting:
            await other.preflight(identity, ticket)
        assert waiting.value.waiting
        for _ in range(30):
            assert await first.download_rate_limit("share", identity.download_principal()) is None
        if not full:
            await hold.release()
            hold = None
        with pytest.raises(ZipAdmissionError) as denied:
            await other.preflight(identity, ticket)
        assert denied.value.status_code == 429 and not denied.value.waiting
    finally:
        if hold is not None:
            await hold.release()
    with pytest.raises(ZipAdmissionError) as invalid:
        await first.validate_ticket(identity, ticket)
    assert invalid.value.status_code == 409
    await (await first.acquire(identity)).release()


async def test_invalid_tickets_win_over_local_capacity_without_consuming_valid_ticket(workers: list[RedisService], monkeypatch: pytest.MonkeyPatch) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    busy, issuer = [ZipAdmission(worker, namespace=key) for worker in workers[:2]]
    identity = public("a")
    replay, valid = uuid4(), uuid4()
    await issuer.preflight(identity, replay)
    await (await issuer.acquire(identity, replay)).release()
    with monkeypatch.context() as outage:
        outage.setattr(workers[0], "zip_admission_transition", AsyncMock(side_effect=ZipAdmissionUnavailableError(confirmed_outage=True)))
        hold = await busy.acquire(identity)
    await issuer.preflight(identity, valid)
    try:
        for claimed_identity, ticket in ((identity, replay), (identity, uuid4()), (replace(identity, fingerprint="different"), valid)):
            with pytest.raises(ZipAdmissionError) as invalid:
                await busy.acquire(claimed_identity, ticket)
            assert invalid.value.status_code == 409
        with pytest.raises(ZipAdmissionError) as full:
            await busy.acquire(identity, valid)
        assert full.value.status_code == 429
    finally:
        await hold.release()
    await (await issuer.acquire(identity, valid)).release()


@pytest.mark.parametrize("locally_full", [False, True], ids=["shared-acquire", "local-cap-validate"])
@pytest.mark.parametrize("issued", [False, True], ids=["early-cancelled", "redeemed"])
async def test_other_worker_remembers_replay_during_confirmed_outage(workers: list[RedisService], monkeypatch: pytest.MonkeyPatch, *, locally_full: bool, issued: bool) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    issuer, other = [ZipAdmission(worker, namespace=key) for worker in workers[:2]]
    identity = public("a")
    ticket = uuid4()
    if issued:
        await issuer.preflight(identity, ticket)
        await (await issuer.acquire(identity, ticket)).release()
    else:
        await issuer.preflight(identity, ticket, cancel=True)
    hold = await other.acquire(identity) if locally_full else None
    try:
        with pytest.raises(ZipAdmissionError) as replay:
            await other.acquire(identity, ticket)
        assert replay.value.status_code == 409
    finally:
        if hold is not None:
            await hold.release()

    monkeypatch.setattr(workers[1], "zip_admission_transition", AsyncMock(side_effect=ZipAdmissionUnavailableError(confirmed_outage=True)))
    with pytest.raises(ZipAdmissionError) as unavailable:
        await other.preflight(owner("different"), ticket)
    assert unavailable.value.status_code == 503
    assert await other.preflight(identity, uuid4())


@pytest.mark.parametrize("cancel", [False, True], ids=["ambiguous", "cancelled"])
async def test_uncertain_acquire_releases_shared_claim_and_local_mirror(workers: list[RedisService], monkeypatch: pytest.MonkeyPatch, cancel: bool) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    first, other = [ZipAdmission(worker, namespace=key) for worker in workers[:2]]
    identity, ticket = public("a"), uuid4()
    await first.preflight(identity, ticket)
    committed = asyncio.Event()
    transition = workers[0].zip_admission_transition

    async def lose_reply(keys: tuple[str, ...], *args: str) -> str:
        result = await transition(keys, *args)
        if args[0] == "acquire":
            committed.set()
            if cancel:
                await asyncio.Future()
            raise ZipAdmissionUnavailableError()
        return result

    with monkeypatch.context() as broken:
        broken.setattr(workers[0], "zip_admission_transition", lose_reply)
        task = asyncio.create_task(first.acquire(identity, ticket))
        try:
            async with asyncio.timeout(2):
                await committed.wait()
                if cancel:
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                else:
                    with pytest.raises(ZipAdmissionError) as ambiguous:
                        await task
                    assert ambiguous.value.status_code == 503
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    # If either mirror kept the token, the same visitor would hit its one slot.
    await (await other.acquire(identity)).release()
    await (await first.acquire(identity)).release()


async def test_download_budget_outage_is_advisory_only_and_other_failures_fail_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    redis = RedisService(None, None, available=False)
    admission = ZipAdmission(redis)
    identity = owner("a")
    strict = AsyncMock(side_effect=ZipAdmissionUnavailableError())
    monkeypatch.setattr(redis, "zip_admission_fixed_window", strict)
    with pytest.raises(ZipAdmissionError) as ambiguous:
        await admission.download_rate_limit("owner", identity.owner_id)
    assert ambiguous.value.status_code == 503
    strict.side_effect = ZipAdmissionUnavailableError(confirmed_outage=True)
    for _ in range(30):
        assert await admission.preflight(identity, uuid4())
        assert await admission.download_rate_limit("owner", identity.owner_id) is None
    assert await admission.download_rate_limit("owner", identity.owner_id) is not None


@_ledger_modes
async def test_early_handoff_probe_matches_wire_identity_and_never_consumes(admission: ZipAdmission) -> None:
    identity = replace(public("a"), fingerprint="request-target", wire_fingerprint="wire-target")
    ticket = uuid4()
    principal = identity.download_principal()
    await admission.preflight(identity, ticket)
    for ip, visitor, wire in (("other-ip", identity.visitor_id, "wire-target"), (principal, "other-visitor", "wire-target"), (principal, identity.visitor_id, "wrong")):
        assert not await admission.has_live_reservation(ticket, "share", ip, visitor_id=visitor, wire_fingerprint=wire)
    for _ in range(2):
        assert await admission.has_live_reservation(ticket, "share", principal, visitor_id=identity.visitor_id, wire_fingerprint="wire-target")
    await (await admission.acquire(identity, ticket)).release()
    assert not await admission.has_live_reservation(ticket, "share", principal, visitor_id=identity.visitor_id, wire_fingerprint="wire-target")


async def test_shared_workers_cannot_both_reserve_final_download_credit(workers: list[RedisService]) -> None:
    key = f"test:zip:{{{uuid4().hex}}}"
    first, other = [ZipAdmission(worker, namespace=key) for worker in workers[:2]]
    identity = owner("a")
    for _ in range(29):
        assert await first.download_rate_limit("owner", identity.owner_id) is None
    tickets = (uuid4(), uuid4())
    results = await asyncio.gather(first.preflight(identity, tickets[0]), other.preflight(identity, tickets[1]), return_exceptions=True)
    assert results.count(False) == 1
    error = next(result for result in results if isinstance(result, ZipAdmissionError))
    assert error.status_code == 429 and not error.waiting
    await (await other.acquire(identity, tickets[results.index(False)])).release()
    with pytest.raises(ZipAdmissionError) as denied:
        await first.validate_ticket(identity, tickets[results.index(error)])
    assert denied.value.status_code == 409
