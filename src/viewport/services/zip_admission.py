"""Identity-bound ZIP reservations and finite distributed concurrency leases."""

import json
import time
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal
from uuid import UUID, uuid4

from fastapi import HTTPException

from viewport.services.fixed_window import FallbackWindowStore
from viewport.services.redis_service import RedisService, ZipAdmissionUnavailableError

_KEY = "viewport:zip:{admission-v2}"
_RETRY_SECONDS = "3"
MAX_ACTIVE_ZIPS = 8
_MAX_CLOSED_TICKETS = 512
Op = Literal["preflight", "cancel", "acquire", "renew", "release"]


@dataclass(frozen=True, slots=True)
class _Limits:
    lease_ms: int = 60_000
    reservation_ms: int = 15_000
    idle_wait_ms: int = 25_000
    max_wait_ms: int = 120_000

    def script_args(self) -> tuple[str, ...]:
        return tuple(map(str, (self.lease_ms, self.reservation_ms, self.idle_wait_ms, self.max_wait_ms, _MAX_CLOSED_TICKETS)))


@dataclass(frozen=True, slots=True)
class ZipGroup:
    key: str
    active_cap: int
    queue_cap: int
    busy: bool = False

    @property
    def rejection(self) -> str:
        return "busy" if self.busy else "limited"


@dataclass(frozen=True, slots=True)
class ZipIdentity:
    """Verified caller digests; no request data or raw user identifiers enter the ledger."""

    scope: Literal["owner", "share"]
    owner_id: str
    share_id: str | None = None
    visitor_id: str | None = None
    ip: str | None = None
    fingerprint: str | None = None

    def groups(self) -> tuple[ZipGroup, ...]:
        global_group = ZipGroup("all", MAX_ACTIVE_ZIPS, 64, busy=True)
        if self.scope == "owner":
            return global_group, ZipGroup("owners", MAX_ACTIVE_ZIPS, 16), ZipGroup(f"owner:{self.owner_id}", 2, 4)
        if not (self.share_id and self.visitor_id and self.ip):
            raise ValueError("Public ZIP admission requires share, visitor, and IP identities")
        return (
            global_group,
            ZipGroup("public", MAX_ACTIVE_ZIPS - 2, 48, busy=True),
            ZipGroup(f"visitor:{self.visitor_id}", 1, 1),
            ZipGroup(f"ip:{self.ip}", 3, 4),
            ZipGroup(f"ip-share:{self.ip}:{self.share_id}", 1, 1),
            ZipGroup(f"share:{self.share_id}", 2, 8),
            ZipGroup(f"content:{self.owner_id}", 3, 12),
        )


class ZipAdmissionError(HTTPException):
    def __init__(self, result: str) -> None:
        self.waiting = result.startswith("waiting_")
        reason = result.removeprefix("waiting_")
        status, detail = {
            "invalid": (409, "ZIP reservation is missing, expired, or already used"),
            "limited": (429, "Too many active ZIP downloads for this identity"),
            "busy": (503, "ZIP downloads are busy; try again shortly"),
        }[reason]
        headers = {"Cache-Control": "no-store"}
        if status != 409:
            headers["Retry-After"] = _RETRY_SECONDS
        if self.waiting:
            headers["X-Zip-Queue"] = "waiting"
        super().__init__(status_code=status, detail=detail, headers=headers)


def _blocked(counts: Counter[str], groups: tuple[ZipGroup, ...], *, queue: bool = False) -> ZipGroup | None:
    return next((group for group in groups if counts[group.key] >= (group.queue_cap if queue else group.active_cap)), None)


@dataclass(slots=True)
class _Hold:
    groups: tuple[ZipGroup, ...]
    expires: int


@dataclass(slots=True)
class _Reservation(_Hold):
    fingerprint: str | None
    refreshed: bool = False


@dataclass(slots=True)
class _Wait(_Hold):
    fingerprint: str | None
    deadline: int


class _LocalLedger:
    """Process-local cap mirror and single-worker fallback; never awaits while mutating."""

    def __init__(self, limits: _Limits, clock: Callable[[], float]) -> None:
        self.limits = limits
        self.clock = clock
        self.active: dict[str, _Hold] = {}
        self.reservations: dict[str, _Reservation] = {}
        self.waiting: dict[str, _Wait] = {}
        self.closed: dict[str, int] = {}

    def step(self, op: Op, identity: ZipIdentity | None = None, ticket: str = "", token: str = "") -> str:
        limits = self.limits
        now = int(self.clock() * 1000)
        for holds in (self.active, self.reservations, self.waiting):
            for identifier in [key for key, value in holds.items() if value.expires <= now]:
                del holds[identifier]
        for identifier in [key for key, expires in self.closed.items() if expires <= now]:
            del self.closed[identifier]
        if op in ("renew", "release"):
            hold = self.active.get(token)
            if hold is None:
                return "invalid"
            if op == "renew":
                hold.expires = now + limits.lease_ms
            else:
                del self.active[token]
            return "ok"
        assert identity is not None
        groups = identity.groups()
        reserved = self.reservations.get(ticket)
        queued = self.waiting.get(ticket)
        if any(item and (item.groups != groups or item.fingerprint != identity.fingerprint) for item in (reserved, queued)):
            return "invalid"
        if not (reserved or queued) and ticket in self.closed:
            return "ok" if op == "cancel" else "invalid"
        if op == "cancel":
            if not (reserved or queued) and not self._mark_ticket(ticket, now, limits.max_wait_ms):
                return "busy"
            self.reservations.pop(ticket, None)
            self.waiting.pop(ticket, None)
            self.closed[ticket] = now + limits.max_wait_ms
            return "ok"
        if reserved:
            if op == "acquire":
                self.closed[ticket] = now + limits.max_wait_ms
                self.active[token] = _Hold(groups, now + limits.lease_ms)
                del self.reservations[ticket]
            elif not reserved.refreshed:
                reserved.refreshed = True
                reserved.expires = now + limits.reservation_ms
            elif reserved.expires - now < limits.reservation_ms // 2:
                return "invalid"
            return "ok"
        if op == "acquire" and ticket:
            return "invalid"
        counts = Counter(group.key for holds in (self.active, self.reservations) for hold in holds.values() for group in hold.groups)
        for identifier, item in self.waiting.items():
            if identifier == ticket:
                break
            if _blocked(counts, item.groups) is None:
                counts.update(group.key for group in item.groups)
        if (blocked := _blocked(counts, groups)) is not None:
            result = blocked.rejection
            if op != "preflight" or not ticket:
                return result
            if queued:
                queued.expires = min(now + limits.idle_wait_ms, queued.deadline)
            else:
                queue_counts = Counter(group.key for item in self.waiting.values() for group in item.groups)
                if (full := _blocked(queue_counts, groups, queue=True)) is not None:
                    return full.rejection
                if not self._mark_ticket(ticket, now, limits.max_wait_ms):
                    return "busy"
                self.waiting[ticket] = _Wait(groups, now + limits.idle_wait_ms, identity.fingerprint, now + limits.max_wait_ms)
            return "waiting_" + result
        if op == "acquire":
            self.active[token] = _Hold(groups, now + limits.lease_ms)
        elif ticket:
            ttl = max(limits.max_wait_ms, 2 * limits.reservation_ms)
            if not queued and not self._mark_ticket(ticket, now, ttl):
                return "busy"
            self.closed[ticket] = now + ttl
            self.waiting.pop(ticket, None)
            self.reservations[ticket] = _Reservation(groups, now + limits.reservation_ms, identity.fingerprint)
        return "ok"

    def _mark_ticket(self, ticket: str, now: int, ttl: int) -> bool:
        if len(self.closed) >= _MAX_CLOSED_TICKETS:
            return False
        self.closed[ticket] = now + ttl
        return True


@dataclass(slots=True)
class ZipLease:
    _service: "ZipAdmission"
    _token: str
    _identity: ZipIdentity
    _redis: RedisService | None
    _shared_claim: bool = False

    async def renew(self) -> bool:
        """False means the holder lost its lease and must stop streaming."""
        if not self._service._local_holds(self._token):
            return False
        if self._redis is None:
            return self._service._local.step("renew", token=self._token) == "ok"
        started = self._service._clock()
        promoting = not self._shared_claim
        # A cancelled or ambiguous promotion may have written; release by token.
        self._shared_claim = True
        try:
            result = await self._service._shared(self._redis, "acquire" if promoting else "renew", self._identity if promoting else None, token=self._token)
        except ZipAdmissionUnavailableError as exc:
            if not promoting:
                return self._service._local_holds(self._token)  # No extension on failure.
            if not exc.confirmed_outage:
                return False
            self._shared_claim = False
            return self._service._local.step("renew", token=self._token) == "ok"
        if result != "ok":
            self._shared_claim = not promoting
            return False
        return self._service._renew_confirmed(self._token, started)

    async def release(self) -> None:
        try:
            if self._redis is not None and self._shared_claim:
                await self._service._shared(self._redis, "release", token=self._token)
        except ZipAdmissionUnavailableError:
            pass  # The shared hold expires even if the connection is gone.
        finally:
            self._service._local.step("release", token=self._token)


class ZipAdmission:
    def __init__(self, redis_service: RedisService | None = None, *, namespace: str = _KEY, clock: Callable[[], float] = time.monotonic, limits: _Limits = _Limits()) -> None:
        self._redis_service = redis_service
        self._key = namespace
        self._clock = clock
        self._limits = limits
        self._local = _LocalLedger(limits, clock)
        self._shared_tickets: dict[str, float] = {}
        self._rate_fallback = FallbackWindowStore(10_000, clock=clock)

    def _local_holds(self, token: str) -> bool:
        hold = self._local.active.get(token)
        return hold is not None and hold.expires > int(self._clock() * 1000)

    def _renew_confirmed(self, token: str, started: float) -> bool:
        if not self._local_holds(token):
            return False
        self._local.active[token].expires = int(started * 1000) + self._limits.lease_ms
        return self._local_holds(token)

    def _remember_ticket(self, ticket: str, *, required: bool = True) -> float | None:
        if not ticket:
            return None
        now = self._clock()
        # Bound outage replay memory; fail closed rather than evict unexpired tickets.
        if len(self._shared_tickets) >= 4096:
            self._shared_tickets = {key: expires for key, expires in self._shared_tickets.items() if expires > now}
            if len(self._shared_tickets) >= 4096 and ticket not in self._shared_tickets:
                if required:
                    raise ZipAdmissionError("busy")
                return None
        expires = now + self._limits.max_wait_ms / 1000
        self._shared_tickets[ticket] = expires
        return expires

    async def _shared(self, redis: RedisService, op: Op, identity: ZipIdentity | None = None, ticket: str = "", token: str = "") -> str:
        groups = json.dumps([{"key": group.key, "active_cap": group.active_cap, "queue_cap": group.queue_cap, "busy": group.busy} for group in identity.groups()]) if identity is not None else "[]"
        fingerprint = (identity.fingerprint or "") if identity is not None else ""
        return await redis.zip_admission_transition(self._key, f"{self._key}:closed", op, ticket, token, groups, fingerprint, *self._limits.script_args())

    async def preflight(self, identity: ZipIdentity, wait_id: UUID | None = None, *, cancel: bool = False) -> bool:
        """Return True only for confirmed-outage local advisory (no reservation)."""
        ticket = wait_id.hex if wait_id else ""
        if cancel and not ticket:
            return False
        redis = self._redis_service
        op: Op = "cancel" if cancel else "preflight"
        if redis is None:
            result = self._local.step(op, identity, ticket)
        else:
            known = self._shared_tickets.get(ticket, 0) > self._clock()
            marker = self._remember_ticket(ticket, required=not cancel)
            try:
                result = await self._shared(redis, op, identity, ticket)
            except ZipAdmissionUnavailableError as exc:
                if cancel or known or not exc.confirmed_outage:
                    raise ZipAdmissionError("busy") from None
                if self._shared_tickets.get(ticket) == marker:
                    self._shared_tickets.pop(ticket, None)
                local = self._local.step("preflight", identity)
                if local != "ok":
                    raise ZipAdmissionError(local) from None
                return True
        if result != "ok":
            raise ZipAdmissionError(result)
        return False

    async def acquire(self, identity: ZipIdentity, wait_id: UUID | None = None) -> ZipLease:
        token = uuid4().hex
        ticket = wait_id.hex if wait_id else ""
        redis = self._redis_service
        result = self._local.step("acquire", identity, ticket if redis is None else "", token)
        if result != "ok":
            raise ZipAdmissionError(result)
        if redis is None:
            return ZipLease(self, token, identity, None)
        try:
            self._remember_ticket(ticket)
            result = await self._shared(redis, "acquire", identity, ticket, token)
        except ZipAdmissionUnavailableError as exc:
            if exc.confirmed_outage and not ticket:
                return ZipLease(self, token, identity, redis)
            self._local.step("release", token=token)
            raise ZipAdmissionError("busy") from None
        except BaseException:
            self._local.step("release", token=token)
            raise
        if result != "ok":
            self._local.step("release", token=token)
            raise ZipAdmissionError(result)
        return ZipLease(self, token, identity, redis, _shared_claim=True)

    async def rate_limit(self, key: str, *, limit: int, window_seconds: int) -> int | None:
        """Consume a fixed-window attempt; return Retry-After on denial."""
        redis = self._redis_service
        full_key = f"{self._key}:rate:{key}"
        count = None
        if redis is not None:
            count = await redis.fixed_window_increment(full_key, window_seconds)
        if count is None:
            count = await self._rate_fallback.increment(full_key, window_seconds)
        if count is None:
            return window_seconds
        return count.retry_after if count.count > limit else None
