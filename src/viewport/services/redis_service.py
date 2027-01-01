"""Redis Service - Infrastructure layer for Redis operations.

This module provides a clean, reusable Redis client wrapper with:
- Connection pool management
- Graceful degradation when Redis is unavailable
- Async-first interface
- Proper lifecycle management for FastAPI
"""

import asyncio
import builtins
import logging
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

from pydantic_settings import BaseSettings, SettingsConfigDict
from redis.asyncio import ConnectionPool, Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.commands.core import AsyncScript
from redis.exceptions import AuthenticationError, AuthorizationError, BusyLoadingError, ExternalAuthProviderError, MaxClientsReachedError, MaxConnectionsError, RedisError
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from viewport.services.zip_admission_script import ZIP_ADMISSION_SCRIPT
from viewport.storage_metrics import RedisOperation, redis_operation

logger = logging.getLogger(__name__)
_REDIS_DEADLINE = 1.0
_RECONNECT_DELAY = 5.0
_NO_REDIS_RETRY = Retry(NoBackoff(), 0)


FIXED_WINDOW_INCREMENT_SCRIPT = """
local count = redis.call('INCR', KEYS[1])
if count == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
    ttl = tonumber(ARGV[1])
end
return {count, ttl}
"""

SET_IF_ABSENT_OR_MATCH_SCRIPT = """
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2]) then
    return 1
end
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return 1
end
return 0
"""

DELETE_IF_VALUE_SCRIPT = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
end
return 0
"""

SET_IF_VALUE_SCRIPT = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('SET', KEYS[1], ARGV[2], 'XX', 'EX', ARGV[3])
end
return 0
"""


def _is_transport_error(error: Exception) -> bool:
    if isinstance(error, RedisConnectionError):
        # Several explicit server responses inherit from ConnectionError in redis-py.
        return error.status_code is None and not isinstance(error, (AuthenticationError, AuthorizationError, BusyLoadingError, ExternalAuthProviderError, MaxClientsReachedError, MaxConnectionsError))
    return isinstance(error, (RedisTimeoutError, TimeoutError))


class RedisSettings(BaseSettings):
    """Redis connection settings loaded from environment."""

    redis_url: str = "redis://localhost:6379/1"
    redis_max_connections: int = 20
    redis_socket_connect_timeout: float = 1.0
    redis_socket_timeout: float = 1.0
    redis_retry_on_timeout: bool = True
    redis_decode_responses: bool = True

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )


@lru_cache(maxsize=1)
def get_redis_settings() -> RedisSettings:
    """Get cached Redis settings instance."""
    return RedisSettings()


@dataclass
class PipelineContext:
    """Context for batching Redis commands in a pipeline."""

    pipeline: Any  # redis.asyncio.client.Pipeline
    service: "RedisService"

    def set(self, key: str, value: str, ex: int | None = None) -> "PipelineContext":
        """Queue a SET command."""
        self.pipeline.set(key, value, ex=ex)
        return self

    def get(self, key: str) -> "PipelineContext":
        """Queue a GET command."""
        self.pipeline.get(key)
        return self

    def delete(self, *keys: str) -> "PipelineContext":
        """Queue a DELETE command."""
        self.pipeline.delete(*keys)
        return self

    def sadd(self, key: str, *members: str) -> "PipelineContext":
        """Queue a SADD command."""
        self.pipeline.sadd(key, *members)
        return self

    def srem(self, key: str, *members: str) -> "PipelineContext":
        """Queue a SREM command."""
        self.pipeline.srem(key, *members)
        return self

    def expire(self, key: str, seconds: int) -> "PipelineContext":
        """Queue an EXPIRE command."""
        self.pipeline.expire(key, seconds)
        return self

    def zadd(self, key: str, mapping: dict[str, float]) -> "PipelineContext":
        """Queue a ZADD command."""
        self.pipeline.zadd(key, mapping)
        return self

    def zremrangebyscore(self, key: str, minimum: float, maximum: float) -> "PipelineContext":
        """Queue a ZREMRANGEBYSCORE command."""
        self.pipeline.zremrangebyscore(key, minimum, maximum)
        return self

    def zcount(self, key: str, minimum: float, maximum: float) -> "PipelineContext":
        """Queue a ZCOUNT command."""
        self.pipeline.zcount(key, minimum, maximum)
        return self

    async def execute(self) -> list[Any]:
        """Execute all queued commands."""
        with redis_operation("pipeline"):
            result = await self.pipeline.execute()
        return list(result) if result else []


@dataclass(frozen=True)
class FixedWindowIncrement:
    """Result of an atomic fixed-window counter increment."""

    count: int
    retry_after: int


def _parse_fixed_window(result: object) -> FixedWindowIncrement:
    if not isinstance(result, (list, tuple)) or len(result) != 2:
        raise ValueError("invalid Redis fixed-window result")
    count, ttl = result
    if type(count) is not int or type(ttl) is not int or count < 1 or ttl < 0:
        raise ValueError("invalid Redis fixed-window count or TTL")
    return FixedWindowIncrement(count=count, retry_after=max(ttl, 1))


class ZipAdmissionUnavailableError(Exception):
    """A shared admission transition was not confirmed."""

    def __init__(self, *, confirmed_outage: bool = False) -> None:
        self.confirmed_outage = confirmed_outage


class RedisService:
    """Redis service with graceful degradation and clean interface.

    This service wraps the Redis client providing:
    - Connection pool management
    - Automatic graceful degradation when Redis is unavailable
    - Clean async interface for common operations
    - Pipeline support for batch operations

    Example:
        # In FastAPI lifespan
        redis_service = await RedisService.create()

        # In route handlers
        value = await redis_service.get("key")
        await redis_service.set("key", "value", ex=3600)

        # Batch operations
        async with redis_service.pipeline() as pipe:
            pipe.set("key1", "value1", ex=3600)
            pipe.set("key2", "value2", ex=3600)
            results = await pipe.execute()
    """

    def __init__(
        self,
        client: Redis | None,
        pool: ConnectionPool | None,
        *,
        available: bool = True,
        settings: RedisSettings | None = None,
    ):
        """Initialize RedisService.

        Use RedisService.create() factory method instead of direct instantiation.
        """
        self._client = client
        self._pool = pool
        self._available = available
        self._confirmed_outage = not available
        self._settings = settings
        self._reconnect_lock = asyncio.Lock()
        self._next_reconnect_at = 0.0
        self._fixed_window_script: AsyncScript | None = None
        self._set_if_absent_script: AsyncScript | None = None
        self._set_if_value_script: AsyncScript | None = None
        self._zip_admission_script: AsyncScript | None = None

    @classmethod
    async def create(cls, settings: RedisSettings | None = None) -> "RedisService":
        """Factory method to create and connect RedisService.

        Args:
            settings: Optional Redis settings. Uses environment settings if not provided.

        Returns:
            Configured RedisService instance. If Redis is unavailable,
            returns a degraded instance that returns None for all operations.
        """
        resolved_settings = settings or get_redis_settings()
        client: Redis | None = None

        try:
            pool = ConnectionPool.from_url(
                resolved_settings.redis_url,
                decode_responses=resolved_settings.redis_decode_responses,
                max_connections=resolved_settings.redis_max_connections,
                socket_connect_timeout=resolved_settings.redis_socket_connect_timeout,
                socket_timeout=resolved_settings.redis_socket_timeout,
                retry_on_timeout=resolved_settings.redis_retry_on_timeout,
            )
            client = Redis(connection_pool=pool)

            # This dedicated fresh connection/PING cannot have sent an application write.
            with redis_operation("ping"):
                async with asyncio.timeout(_REDIS_DEADLINE):
                    await client.ping()  # type: ignore[misc]
            logger.info("Redis connection established successfully")

            return cls(client, pool, available=True, settings=resolved_settings)

        except Exception as e:
            logger.warning("Redis unavailable, operating in degraded mode: %s", e)
            if client is not None:
                try:
                    async with asyncio.timeout(_REDIS_DEADLINE):
                        await client.aclose(close_connection_pool=True)
                except Exception as close_error:
                    logger.debug("Failed to close unavailable Redis client: %s", close_error)
            degraded = cls(None, None, available=False, settings=resolved_settings)
            degraded._confirmed_outage = _is_transport_error(e)
            return degraded

    @property
    def is_available(self) -> bool:
        """Check if Redis is available."""
        return self._available and self._client is not None

    async def close(self) -> None:
        """Close Redis connection and connection pool."""
        try:
            if self._client is None:
                return
            try:
                await self._client.aclose(close_connection_pool=True)
                logger.info("Redis client closed successfully")
            except Exception as e:
                logger.error("Error closing Redis client: %s", e)
        finally:
            self._client = None
            self._pool = None
            self._available = False
            self._settings = None
            self._confirmed_outage = False
            self._fixed_window_script = None
            self._set_if_absent_script = None
            self._set_if_value_script = None
            self._zip_admission_script = None

    async def ping(self) -> bool:
        """Ping Redis to check connection."""
        if not self.is_available:
            return False
        try:
            with redis_operation("ping"):
                await self._client.ping()  # type: ignore[union-attr, misc]
            return True
        except RedisError:
            return False

    async def get(self, key: str, *, raise_on_error: bool = False) -> str | None:
        """Return None for absent keys or unavailable Redis; optionally propagate command failures."""
        if not self.is_available:
            return None
        try:
            with redis_operation("get"):
                value = await self._client.get(key)  # type: ignore[union-attr]
                return self._coerce_text(value)
        except RedisError as e:
            if raise_on_error:
                raise
            logger.warning("Redis GET failed for key %s: %s", key, e)
            return None

    async def set(
        self,
        key: str,
        value: str,
        ex: int | None = None,
    ) -> bool:
        """Set a value in Redis.

        Args:
            key: The key to set
            value: The value to store
            ex: Optional expiration time in seconds

        Returns:
            True if successful, False if Redis unavailable or operation failed.
        """
        if not self.is_available:
            return False
        try:
            with redis_operation("set"):
                await self._client.set(key, value, ex=ex)  # type: ignore[union-attr]
            return True
        except RedisError as e:
            logger.warning("Redis SET failed for key %s: %s", key, e)
            return False

    async def set_if_absent(self, key: str, value: str, *, ex: int) -> bool | None:
        """Acquire a key or recognize its token on retry without renewing its TTL."""
        if not self.is_available:
            await self._reconnect_if_due()
        client = self._client
        if not self.is_available or client is None:
            return None
        try:
            script = self._set_if_absent_script
            if script is None:
                script = client.register_script(SET_IF_ABSENT_OR_MATCH_SCRIPT)
                self._set_if_absent_script = script
            with redis_operation("set_if_absent"):
                return bool(await script(keys=(key,), args=(value, ex), client=client))
        except RedisError as exc:
            logger.warning("Redis reservation failed for key %s: %s", key, exc)
            if _is_transport_error(exc):
                self._mark_unavailable(client)
            return None

    async def set_if_value(self, key: str, expected_value: str, value: str, *, ex: int) -> bool:
        """Replace a matching value and set its expiration atomically."""
        client = self._client
        if client is None:
            return False
        try:
            script = self._set_if_value_script
            if script is None:
                script = client.register_script(SET_IF_VALUE_SCRIPT)
                self._set_if_value_script = script
            with redis_operation("set_if_value"):
                return bool(await script(keys=(key,), args=(expected_value, value, ex), client=client))
        except RedisError as exc:
            logger.warning("Redis conditional set failed for key %s: %s", key, exc)
            return False

    async def delete_if_value(self, key: str, expected_value: str) -> bool:
        """Delete a key only if its current value matches, without changing its TTL otherwise."""
        client = self._client
        if client is None:
            return False
        try:
            script = client.register_script(DELETE_IF_VALUE_SCRIPT)
            with redis_operation("delete_if_value"):
                return bool(await script(keys=(key,), args=(expected_value,), client=client))
        except RedisError as exc:
            logger.warning("Redis conditional delete failed for key %s: %s", key, exc)
            return False

    async def mget(self, keys: list[str], *, raise_on_error: bool = False) -> dict[str, str]:
        """Get multiple values from Redis.

        Args:
            keys: List of keys to retrieve
            raise_on_error: Propagate command failures instead of returning an empty mapping.

        Returns:
            Dictionary mapping keys to values (only includes keys that exist).
        """
        if not self.is_available or not keys:
            return {}
        try:
            with redis_operation("mget"):
                values = await self._client.mget(keys)  # type: ignore[union-attr]
                result: dict[str, str] = {}
                for key, value in zip(keys, values, strict=False):
                    decoded = self._coerce_text(value)
                    if decoded is not None:
                        result[key] = decoded
                return result
        except RedisError as e:
            if raise_on_error:
                raise
            logger.warning("Redis MGET failed: %s", e)
            return {}

    async def delete(self, *keys: str) -> int:
        """Delete one or more keys from Redis.

        Returns:
            Number of keys deleted, 0 if Redis unavailable.
        """
        if not self.is_available or not keys:
            return 0
        try:
            with redis_operation("delete"):
                result = await self._client.delete(*keys)  # type: ignore[union-attr]
            return int(result)
        except RedisError as e:
            logger.warning("Redis DELETE failed: %s", e)
            return 0

    async def fixed_window_increment(self, key: str, window_seconds: int) -> FixedWindowIncrement | None:
        """Atomically increment a counter and return its remaining window.

        ``None`` means Redis was unavailable or the operation failed. Callers
        must choose an explicit degradation policy instead of treating that as
        a zero count.
        """
        if window_seconds <= 0:
            raise ValueError("window_seconds must be positive")
        if not self.is_available:
            await self._reconnect_if_due()
        if not self.is_available:
            return None

        client = self._client
        if client is None:
            return None

        try:
            script = self._get_fixed_window_script(client)
            with redis_operation("fixed_window_increment"):
                async with asyncio.timeout(_REDIS_DEADLINE):
                    result = await script(keys=(key,), args=(window_seconds,), client=client)
                return _parse_fixed_window(result)
        except (RedisError, TimeoutError, ValueError) as exc:
            logger.warning("Redis fixed-window increment failed: %s", exc)
            if _is_transport_error(exc):
                self._mark_unavailable(client)
            return None

    async def zip_admission_fixed_window(self, key: str, window_seconds: int) -> FixedWindowIncrement:
        """Increment a ZIP rate counter without replaying an uncertain write."""
        if window_seconds <= 0:
            raise ValueError("window_seconds must be positive")
        async with self._zip_admission_connection("fixed_window_increment") as (client, single):
            script = self._get_fixed_window_script(client)
            return _parse_fixed_window(await script(keys=(key,), args=(window_seconds,), client=single))

    async def zip_admission_transition(self, keys: tuple[str, ...], *args: str) -> str:
        """Run exactly one admission operation; never fall back on an ambiguous write."""
        # A token-scoped release can clean up an ambiguous acquire on the existing pool.
        release = len(args) >= 3 and args[0] == "release" and bool(args[2])
        async with self._zip_admission_connection("zip_admission", release=release) as (client, single):
            if self._zip_admission_script is None:
                self._zip_admission_script = client.register_script(ZIP_ADMISSION_SCRIPT)
            result = await self._zip_admission_script(keys=keys, args=args, client=single)
            if isinstance(result, bytes):
                return result.decode("utf-8")
            if not isinstance(result, str):
                raise ValueError("invalid Redis ZIP transition result")
            return result

    def _get_fixed_window_script(self, client: Redis) -> AsyncScript:
        if self._fixed_window_script is None:
            self._fixed_window_script = client.register_script(FIXED_WINDOW_INCREMENT_SCRIPT)
        return self._fixed_window_script

    @asynccontextmanager
    async def _zip_admission_connection(self, operation: RedisOperation, *, release: bool = False) -> AsyncIterator[tuple[Redis, Redis]]:
        if not release and not self.is_available:
            await self._reconnect_if_due()
        client = self._client
        if client is None or (not release and not self.is_available):
            raise ZipAdmissionUnavailableError(confirmed_outage=not release and self._confirmed_outage)
        try:
            with redis_operation(operation):
                async with asyncio.timeout(_REDIS_DEADLINE), client.client() as single:
                    connection = single.connection
                    assert connection is not None
                    retry, connection.retry = connection.retry, _NO_REDIS_RETRY
                    try:
                        yield client, single
                    finally:
                        connection.retry = retry
        except (RedisError, TimeoutError, ValueError) as exc:
            logger.warning("Redis ZIP admission failed: %s", type(exc).__name__)
            if _is_transport_error(exc):
                self._mark_unavailable(client)
            raise ZipAdmissionUnavailableError from exc

    def _mark_unavailable(self, client: Redis | None) -> None:
        # A write failure is ambiguous; only a new connection/PING may confirm an outage.
        if self._client is client and self._available:
            self._available = False
            self._confirmed_outage = False
            self._next_reconnect_at = time.monotonic() + _RECONNECT_DELAY

    async def _reconnect_if_due(self) -> None:
        """Retry a failed startup/connection so fallback is not permanent."""
        settings = self._settings
        if settings is None or time.monotonic() < self._next_reconnect_at:
            return

        async with self._reconnect_lock:
            if self.is_available or self._settings is None or time.monotonic() < self._next_reconnect_at:
                return
            self._next_reconnect_at = time.monotonic() + _RECONNECT_DELAY
            # Do not let concurrent callers fall back on an old probe while its replacement is pending.
            self._confirmed_outage = False
            replacement = await type(self).create(self._settings)
            if not replacement.is_available:
                self._confirmed_outage = replacement._confirmed_outage
                return

            old_client = self._client
            self._client = replacement._client
            self._pool = replacement._pool
            self._fixed_window_script = None
            self._set_if_absent_script = None
            self._set_if_value_script = None
            self._zip_admission_script = None
            self._available = True
            self._confirmed_outage = False
            self._next_reconnect_at = 0.0
            replacement._client = None
            replacement._pool = None
            replacement._available = False
            if old_client is not None:
                try:
                    async with asyncio.timeout(_REDIS_DEADLINE):
                        await old_client.aclose(close_connection_pool=True)
                except Exception as exc:
                    logger.debug("Failed to close stale Redis client during reconnect: %s", exc)
            logger.info("Redis connection restored after degraded startup/runtime state")

    async def sadd(self, key: str, *members: str) -> int:
        """Add members to a set.

        Returns:
            Number of members added, 0 if Redis unavailable.
        """
        if not self.is_available or not members:
            return 0
        try:
            with redis_operation("sadd"):
                result = await self._client.sadd(key, *members)  # type: ignore[union-attr, misc]
            return int(result)
        except RedisError as e:
            logger.warning("Redis SADD failed for key %s: %s", key, e)
            return 0

    async def sunion(self, *keys: str) -> builtins.set[str]:
        """Get union of multiple sets.

        Returns:
            Set of all members, empty set if Redis unavailable.
        """
        if not self.is_available or not keys:
            return builtins.set()
        try:
            with redis_operation("sunion"):
                result = await self._client.sunion(list(keys))  # type: ignore[union-attr, misc]
            coerced: builtins.set[str] = builtins.set()
            for m in result:
                text = self._coerce_text(m)
                if text is not None:
                    coerced.add(text)
            return coerced
        except RedisError as e:
            logger.warning("Redis SUNION failed: %s", e)
            return builtins.set()

    @asynccontextmanager
    async def pipeline(self, transaction: bool = False) -> AsyncIterator[PipelineContext | _NoOpPipelineContext]:
        """Create a pipeline for batching commands.

        Args:
            transaction: If True, execute commands atomically (MULTI/EXEC)

        Yields:
            PipelineContext for queuing commands

        Example:
            async with redis_service.pipeline() as pipe:
                pipe.set("key1", "value1", ex=3600)
                pipe.set("key2", "value2", ex=3600)
                results = await pipe.execute()
        """
        if not self.is_available:
            # Return a no-op pipeline that silently does nothing
            yield _NoOpPipelineContext()
            return

        async with self._client.pipeline(transaction=transaction) as pipe:  # type: ignore[union-attr]
            yield PipelineContext(pipe, self)

    @staticmethod
    def _coerce_text(value: Any) -> str | None:
        """Convert Redis value to string."""
        if value is None:
            return None
        if isinstance(value, bytes):
            return value.decode("utf-8")
        if isinstance(value, str):
            return value
        return str(value)


class _NoOpPipelineContext:
    """No-op pipeline for graceful degradation."""

    def set(self, key: str, value: str, ex: int | None = None) -> "_NoOpPipelineContext":
        return self

    def get(self, key: str) -> "_NoOpPipelineContext":
        return self

    def delete(self, *keys: str) -> "_NoOpPipelineContext":
        return self

    def sadd(self, key: str, *members: str) -> "_NoOpPipelineContext":
        return self

    def srem(self, key: str, *members: str) -> "_NoOpPipelineContext":
        return self

    def expire(self, key: str, seconds: int) -> "_NoOpPipelineContext":
        return self

    def zadd(self, key: str, mapping: dict[str, float]) -> "_NoOpPipelineContext":
        return self

    def zremrangebyscore(self, key: str, minimum: float, maximum: float) -> "_NoOpPipelineContext":
        return self

    def zcount(self, key: str, minimum: float, maximum: float) -> "_NoOpPipelineContext":
        return self

    async def execute(self) -> list[Any]:
        return []


# Module-level instance for singleton access
_redis_service_instance: RedisService | None = None


def set_redis_service(service: RedisService | None) -> None:
    """Set the global RedisService instance (called during lifespan)."""
    global _redis_service_instance
    _redis_service_instance = service


def get_redis_service() -> RedisService | None:
    """Get the global RedisService instance."""
    return _redis_service_instance
