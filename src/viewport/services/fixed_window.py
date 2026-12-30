"""Bounded per-worker fixed windows shared by rate limiters."""

import asyncio
import math
import time
from collections.abc import Callable
from dataclasses import dataclass

from viewport.services.redis_service import FixedWindowIncrement


@dataclass
class _Entry:
    count: int
    expires_at: float


class FallbackWindowStore:
    def __init__(self, max_entries: int, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._max_entries = max_entries
        self._clock = clock
        self._entries: dict[str, _Entry] = {}
        self._lock = asyncio.Lock()

    async def increment(self, key: str, window_seconds: int) -> FixedWindowIncrement | None:
        async with self._lock:
            now = self._clock()
            entry = self._entries.get(key)
            if entry is None or entry.expires_at <= now:
                if key not in self._entries and len(self._entries) >= self._max_entries:
                    self._entries = {stored_key: item for stored_key, item in self._entries.items() if item.expires_at > now}
                    if len(self._entries) >= self._max_entries:
                        return None
                entry = _Entry(count=0, expires_at=now + window_seconds)
                self._entries[key] = entry
            entry.count += 1
            return FixedWindowIncrement(entry.count, max(1, math.ceil(entry.expires_at - now)))
