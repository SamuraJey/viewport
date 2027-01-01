"""Identity-bound ZIP reservations and finite distributed concurrency leases."""

import asyncio
import json
import math
import time
from collections import Counter, OrderedDict
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from typing import Literal
from uuid import UUID, uuid4

import anyio
from fastapi import HTTPException

from viewport.services.redis_service import RedisService, ZipAdmissionUnavailableError

_KEY = "viewport:zip:{admission-v2}"
_RETRY_SECONDS = "3"
MAX_ACTIVE_ZIPS = 8
_QUEUE_ISSUE_LIMIT = 120
_LOCAL_HISTORY_LIMIT = 16_384
_SHARED_OBSERVATION_LIMIT = 512
_ACQUIRE_ABORT_MS = 5000
_MAX_UNKNOWN_CANCELS = 512
_DOWNLOAD_LIMIT = 30
_DOWNLOAD_WINDOW = 60
_CLEANUP_TIMEOUT = 2.0
_RATE_PREFIX = "rate_"
ZipScope = Literal["owner", "share"]
Op = Literal["preflight", "cancel", "validate", "probe", "acquire", "renew", "release"]


@dataclass(frozen=True, slots=True)
class _Limits:
    lease_ms: int = 60_000
    reservation_ms: int = 15_000
    idle_wait_ms: int = 25_000
    max_wait_ms: int = 120_000

    def script_args(self) -> tuple[str, ...]:
        values = (self.lease_ms, self.reservation_ms, self.idle_wait_ms, self.max_wait_ms, _QUEUE_ISSUE_LIMIT, _MAX_UNKNOWN_CANCELS, _DOWNLOAD_LIMIT, _DOWNLOAD_WINDOW)
        return tuple(map(str, values))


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

    scope: ZipScope
    owner_id: str
    share_id: str | None = None
    visitor_id: str | None = None
    ip: str | None = None
    fingerprint: str | None = None
    wire_fingerprint: str | None = None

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

    def download_principal(self) -> str:
        if self.scope == "owner":
            return self.owner_id
        assert self.ip is not None
        return self.ip


def _download_key(scope: ZipScope, principal: str) -> str:
    return f"{scope}:download:{principal}"


def _probe_binding(scope: ZipScope, principal: str, visitor_id: str | None, wire_fingerprint: str) -> str:
    return json.dumps((scope, principal, visitor_id, wire_fingerprint), separators=(",", ":"))


def _identity_probe_binding(identity: ZipIdentity) -> str:
    if not identity.wire_fingerprint:
        return ""
    return _probe_binding(identity.scope, identity.download_principal(), identity.visitor_id, identity.wire_fingerprint)


class ZipAdmissionError(HTTPException):
    def __init__(self, result: str) -> None:
        self.waiting = result.startswith("waiting_")
        reason = result.removeprefix("waiting_")
        if reason in ("invalid_issued", "invalid_unknown"):
            reason = "invalid"
        if reason.startswith(_RATE_PREFIX):
            status, detail, retry = 429, "Too many ZIP requests; try again shortly", reason.removeprefix(_RATE_PREFIX)
        else:
            status, detail = {
                "invalid": (409, "ZIP reservation is missing, expired, or already used"),
                "limited": (429, "Too many active ZIP downloads for this identity"),
                "busy": (503, "ZIP downloads are busy; try again shortly"),
            }[reason]
            retry = _RETRY_SECONDS
        headers = {"Cache-Control": "no-store"}
        if status != 409:
            headers["Retry-After"] = retry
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
    probe_binding: str
    refreshed: bool = False


@dataclass(slots=True)
class _Wait(_Hold):
    fingerprint: str | None
    deadline: int


@dataclass(slots=True)
class _RateWindow:
    count: int
    expires: float


class _LocalRates:
    """Bounded fixed windows, usable inside the synchronous local ledger transition."""

    def __init__(self, clock: Callable[[], float]) -> None:
        self.clock = clock
        self.windows: dict[str, _RateWindow] = {}

    def charge(self, key: str, limit: int, seconds: int, *, consume: bool = True) -> int | None:
        now = self.clock()
        window = self.windows.get(key)
        if window is not None and window.expires > now:
            if window.count >= limit:
                return max(1, math.ceil(window.expires - now))
        elif consume:
            if window is None and len(self.windows) >= 10_000:
                self.windows = {key: window for key, window in self.windows.items() if window.expires > now}
                if len(self.windows) >= 10_000:
                    return seconds
            window = self.windows[key] = _RateWindow(0, now + seconds)
        if consume:
            assert window is not None
            window.count += 1
        return None


class _TicketHistory:
    """Fixed-TTL markers in chronological order; prune only expired entries."""

    def __init__(self) -> None:
        self.expires: OrderedDict[str, int] = OrderedDict()

    def prune(self, now: int) -> None:
        while self.expires:
            ticket = next(iter(self.expires))
            if self.expires[ticket] > now:
                return
            del self.expires[ticket]

    def mark(self, ticket: str, expires: int) -> None:
        self.expires.pop(ticket, None)
        self.expires[ticket] = expires


class _LocalLedger:
    """Process-local cap mirror and single-worker fallback; never awaits while mutating."""

    def __init__(self, limits: _Limits, clock: Callable[[], float], rates: _LocalRates) -> None:
        self.limits = limits
        self.clock = clock
        self.rates = rates
        self.active: dict[str, _Hold] = {}
        self.reservations: dict[str, _Reservation] = {}
        self.waiting: dict[str, _Wait] = {}
        self.history = {(scope, queue): _TicketHistory() for scope in ("owner", "share") for queue in (False, True)}
        self.unknown_cancels = _TicketHistory()

    def step(self, op: Op, identity: ZipIdentity | None = None, ticket: str = "", token: str = "") -> str:
        limits = self.limits
        now = int(self.clock() * 1000)
        for holds in (self.active, self.reservations, self.waiting):
            for identifier in [key for key, value in holds.items() if value.expires <= now]:
                del holds[identifier]
        for history in (*self.history.values(), self.unknown_cancels):
            history.prune(now)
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
            return "invalid_issued"
        bank = next((history for history in self.history.values() if ticket in history.expires), None) if ticket else None
        unknown = ticket in self.unknown_cancels.expires
        marker_expiry = now + max(limits.max_wait_ms, 2 * limits.reservation_ms)
        if op == "validate":
            return "ok" if reserved else "invalid_issued" if bank else "invalid_unknown" if unknown else "invalid"
        if op == "cancel":
            if bank is not None:
                bank.mark(ticket, marker_expiry)
            else:
                if not unknown and len(self.unknown_cancels.expires) >= _MAX_UNKNOWN_CANCELS:
                    return "busy"
                self.unknown_cancels.mark(ticket, marker_expiry)
            self.reservations.pop(ticket, None)
            self.waiting.pop(ticket, None)
            return "ok"
        if not (reserved or queued):
            if bank is not None:
                return "invalid_issued"
            if unknown:
                return "invalid_unknown"
        if reserved:
            if op == "acquire":
                assert bank is not None
                bank.mark(ticket, marker_expiry)
                self.active[token] = _Hold(groups, now + limits.lease_ms)
                del self.reservations[ticket]
            elif not reserved.refreshed:
                reserved.refreshed = True
                reserved.expires = now + limits.reservation_ms
            elif reserved.expires - now < limits.reservation_ms // 2:
                return "invalid_issued"
            return "ok"
        if op == "acquire" and ticket:
            return "invalid_issued" if bank else "invalid"
        counts = Counter(group.key for holds in (self.active, self.reservations) for hold in holds.values() for group in hold.groups)
        for identifier, item in self.waiting.items():
            if identifier == ticket:
                break
            if _blocked(counts, item.groups) is None:
                counts.update(group.key for group in item.groups)
        rate_key = _download_key(identity.scope, identity.download_principal()) if op == "preflight" and ticket else ""
        if (blocked := _blocked(counts, groups)) is not None:
            result = blocked.rejection
            if op != "preflight" or not ticket:
                return result
            retry = self.rates.charge(rate_key, _DOWNLOAD_LIMIT, _DOWNLOAD_WINDOW, consume=False)
            if retry is not None:
                self.waiting.pop(ticket, None)
                return f"{_RATE_PREFIX}{retry}"
            if queued:
                queued.expires = min(now + limits.idle_wait_ms, queued.deadline)
            else:
                queue_counts = Counter(group.key for item in self.waiting.values() for group in item.groups)
                if (full := _blocked(queue_counts, groups, queue=True)) is not None:
                    return full.rejection
                bank = self.history[identity.scope, True]
                if len(bank.expires) >= _LOCAL_HISTORY_LIMIT:
                    return "busy"
                retry = self.rates.charge(f"{rate_key}:queue", _QUEUE_ISSUE_LIMIT, _DOWNLOAD_WINDOW)
                if retry is not None:
                    return f"{_RATE_PREFIX}{retry}"
                bank.mark(ticket, marker_expiry)
                self.waiting[ticket] = _Wait(groups, now + limits.idle_wait_ms, identity.fingerprint, now + limits.max_wait_ms)
            return "waiting_" + result
        if op == "acquire":
            self.active[token] = _Hold(groups, now + limits.lease_ms)
        elif ticket:
            if bank is None:
                bank = self.history[identity.scope, False]
                if len(bank.expires) >= _LOCAL_HISTORY_LIMIT:
                    return "busy"
            self.waiting.pop(ticket, None)
            retry = self.rates.charge(rate_key, _DOWNLOAD_LIMIT, _DOWNLOAD_WINDOW)
            if retry is not None:
                return f"{_RATE_PREFIX}{retry}"
            bank.mark(ticket, marker_expiry)
            self.reservations[ticket] = _Reservation(groups, now + limits.reservation_ms, identity.fingerprint, _identity_probe_binding(identity))
        return "ok"


@dataclass(slots=True)
class ZipLease:
    _service: "ZipAdmission"
    _token: str
    _identity: ZipIdentity
    _redis: RedisService | None
    _shared_claim: bool = False

    def remaining(self) -> float:
        """Seconds left on the last confirmed local or shared lease."""
        return self._service._lease_remaining(self._token)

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
        if self._redis is not None and self._shared_claim:
            await self._service._release_shared(self._redis, self._token)
        else:
            self._service._local.step("release", token=self._token)


class ZipAdmission:
    def __init__(self, redis_service: RedisService | None = None, *, namespace: str = _KEY, clock: Callable[[], float] = time.monotonic, limits: _Limits = _Limits()) -> None:
        self._redis_service = redis_service
        self._key = namespace
        self._clock = clock
        self._limits = limits
        self._rates = _LocalRates(clock)
        self._local = _LocalLedger(limits, clock, self._rates)
        self._shared_tickets = _TicketHistory()
        self._shared_unknown_cancels = _TicketHistory()
        self._untracked_until = 0

    def _local_holds(self, token: str) -> bool:
        return self._lease_remaining(token) > 0

    def _lease_remaining(self, token: str) -> float:
        hold = self._local.active.get(token)
        return max(0.0, hold.expires / 1000 - self._clock()) if hold is not None else 0.0

    def _renew_confirmed(self, token: str, started: float) -> bool:
        if not self._local_holds(token):
            return False
        self._local.active[token].expires = int(started * 1000) + self._limits.lease_ms
        return self._local_holds(token)

    def _remember_ticket(self, ticket: str, *, unknown_cancel: bool = False) -> None:
        if not ticket:
            return
        now = int(self._clock() * 1000)
        expires = now + max(self._limits.max_wait_ms, 2 * self._limits.reservation_ms)
        history = self._shared_unknown_cancels if unknown_cancel else self._shared_tickets
        maximum = _MAX_UNKNOWN_CANCELS if unknown_cancel else _SHARED_OBSERVATION_LIMIT
        history.prune(now)
        if ticket not in history.expires and len(history.expires) >= maximum:
            # Overflow only suppresses ticketed outage advice; shared work continues.
            self._untracked_until = expires
            return
        history.mark(ticket, expires)

    def _known_ticket(self, ticket: str) -> bool:
        now = int(self._clock() * 1000)
        expires = max(self._untracked_until, self._shared_tickets.expires.get(ticket, 0), self._shared_unknown_cancels.expires.get(ticket, 0))
        return bool(ticket) and expires > now

    async def _shared(self, redis: RedisService, op: Op, identity: ZipIdentity | None = None, ticket: str = "", token: str = "", *, probe_binding: str = "") -> str:
        groups = json.dumps([{"key": group.key, "active_cap": group.active_cap, "queue_cap": group.queue_cap, "busy": group.busy} for group in identity.groups()]) if identity is not None else "[]"
        fingerprint = (identity.fingerprint or "") if identity is not None else ""
        rate_key = queue_rate = self._key
        if op == "preflight" and ticket and identity is not None:
            rate_key = f"{self._key}:rate:{_download_key(identity.scope, identity.download_principal())}"
            queue_rate = f"{rate_key}:queue"
            probe_binding = _identity_probe_binding(identity)
        marker = f"{self._key}:issued:{ticket}" if ticket else self._key
        abort = f"{self._key}:aborted:{token}" if op in ("acquire", "release") and token else self._key
        keys = (self._key, marker, f"{self._key}:early-cancel", rate_key, abort, queue_rate)
        return await redis.zip_admission_transition(keys, op, ticket, token, groups, fingerprint, *self._limits.script_args(), probe_binding, str(_ACQUIRE_ABORT_MS))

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
            try:
                result = await self._shared(redis, op, identity, ticket)
            except ZipAdmissionUnavailableError as exc:
                if not exc.confirmed_outage:
                    self._remember_ticket(ticket, unknown_cancel=cancel)
                    raise ZipAdmissionError("busy") from None
                if cancel or self._known_ticket(ticket):
                    raise ZipAdmissionError("busy") from None
                local = self._local.step("preflight", identity)
                if local != "ok":
                    raise ZipAdmissionError(local) from None
                return True
            except asyncio.CancelledError:
                self._remember_ticket(ticket, unknown_cancel=cancel)
                raise
            if result in ("cancelled_issued", "cancelled_unknown"):
                self._remember_ticket(ticket, unknown_cancel=result == "cancelled_unknown")
                return False
            if result in ("ok", "invalid_issued", "invalid_unknown") or result.startswith("waiting_"):
                self._remember_ticket(ticket, unknown_cancel=result == "invalid_unknown")
        if result != "ok":
            raise ZipAdmissionError(result)
        return False

    async def has_live_reservation(self, wait_id: UUID, scope: ZipScope, principal: str, *, wire_fingerprint: str, visitor_id: str | None = None) -> bool:
        """Allow a live prepaid request past the generic attempt gate without consuming its ticket."""
        if not wire_fingerprint or (scope == "share" and not visitor_id):
            return False
        ticket = wait_id.hex
        probe = _probe_binding(scope, principal, visitor_id, wire_fingerprint)
        redis = self._redis_service
        if redis is None:
            reservation = self._local.reservations.get(ticket)
            return reservation is not None and reservation.expires > int(self._clock() * 1000) and reservation.probe_binding == probe
        try:
            return await self._shared(redis, "probe", ticket=ticket, probe_binding=probe) == "ok"
        except ZipAdmissionUnavailableError:
            return False

    async def validate_ticket(self, identity: ZipIdentity, wait_id: UUID) -> None:
        """Validate only; used to preserve explicit-ticket errors at a local capacity gate."""
        ticket = wait_id.hex
        redis = self._redis_service
        try:
            result = self._local.step("validate", identity, ticket) if redis is None else await self._shared(redis, "validate", identity, ticket)
        except ZipAdmissionUnavailableError:
            raise ZipAdmissionError("busy") from None
        if redis is not None and result in ("ok", "invalid_issued", "invalid_unknown"):
            self._remember_ticket(ticket, unknown_cancel=result == "invalid_unknown")
        if result != "ok":
            raise ZipAdmissionError(result)

    async def acquire(self, identity: ZipIdentity, wait_id: UUID | None = None) -> ZipLease:
        token = uuid4().hex
        ticket = wait_id.hex if wait_id else ""
        redis = self._redis_service
        result = self._local.step("acquire", identity, ticket if redis is None else "", token)
        if result != "ok":
            if redis is not None and wait_id is not None:
                await self.validate_ticket(identity, wait_id)
            raise ZipAdmissionError(result)
        if redis is None:
            return ZipLease(self, token, identity, None)
        try:
            result = await self._shared(redis, "acquire", identity, ticket, token)
        except ZipAdmissionUnavailableError as exc:
            if exc.confirmed_outage and not ticket:
                return ZipLease(self, token, identity, redis)
            if not exc.confirmed_outage:
                self._remember_ticket(ticket)
                await self._release_shared(redis, token)
            else:
                self._local.step("release", token=token)
            raise ZipAdmissionError("busy") from None
        except BaseException:
            self._remember_ticket(ticket)
            await self._release_shared(redis, token)
            raise
        if result != "ok":
            self._local.step("release", token=token)
            if result in ("invalid_issued", "invalid_unknown"):
                self._remember_ticket(ticket, unknown_cancel=result == "invalid_unknown")
            raise ZipAdmissionError(result)
        self._remember_ticket(ticket)
        return ZipLease(self, token, identity, redis, _shared_claim=True)

    async def _release_shared(self, redis: RedisService, token: str) -> None:
        try:
            # A possibly committed lease still expires in Valkey if release fails.
            with anyio.move_on_after(_CLEANUP_TIMEOUT, shield=True), suppress(ZipAdmissionUnavailableError):
                await self._shared(redis, "release", token=token)
        finally:
            self._local.step("release", token=token)

    async def download_rate_limit(self, scope: ZipScope, principal: str) -> int | None:
        return await self.rate_limit(_download_key(scope, principal), limit=_DOWNLOAD_LIMIT, window_seconds=_DOWNLOAD_WINDOW)

    async def rate_limit(self, key: str, *, limit: int, window_seconds: int) -> int | None:
        """Consume a fixed-window attempt; return Retry-After on denial."""
        redis = self._redis_service
        full_key = f"{self._key}:rate:{key}"
        if redis is not None:
            try:
                count = await redis.zip_admission_fixed_window(full_key, window_seconds)
            except ZipAdmissionUnavailableError as exc:
                if not exc.confirmed_outage:
                    raise ZipAdmissionError("busy") from None
            else:
                return count.retry_after if count.count > limit else None
        return self._rates.charge(key, limit, window_seconds)
