"""
Tests for RedisService.

Tests cover connection management, graceful degradation, and common operations.
"""

import asyncio
from unittest.mock import AsyncMock, MagicMock, PropertyMock, patch
from uuid import uuid4

import pytest
from redis.asyncio import Redis
from redis.asyncio.connection import AbstractConnection
from redis.exceptions import AuthenticationError, AuthorizationError, BusyLoadingError, MaxClientsReachedError, MaxConnectionsError, NoPermissionError, RedisError, ResponseError
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from viewport.services.redis_service import FIXED_WINDOW_INCREMENT_SCRIPT, RedisService, RedisSettings, ZipAdmissionUnavailableError, _NoOpPipelineContext
from viewport.services.zip_admission import ZipAdmission, ZipAdmissionError, ZipIdentity


@pytest.mark.asyncio
async def test_expiring_reservation_can_only_be_released_by_current_owner(valkey_container: str):
    async with Redis.from_url(valkey_container, decode_responses=True) as client:
        service = RedisService(client, None)
        key = f"project-view-window:test:{uuid4()}"

        assert await service.set_if_absent(key, "first-request", ex=120) is True
        first_ttl = await client.pttl(key)
        assert await service.set_if_absent(key, "first-request", ex=240) is True
        assert await service.set_if_absent(key, "later-request", ex=240) is False
        assert 0 < await client.pttl(key) <= first_ttl <= 120_000

        await client.pexpireat(key, 1)
        assert await service.set_if_absent(key, "later-request", ex=5) is True
        assert await service.delete_if_value(key, "first-request") is False
        second_expiration = await client.pexpiretime(key)
        assert await service.set_if_value(key, "first-request", "recorded", ex=120) is False
        assert await client.get(key) == "later-request"
        assert await client.pexpiretime(key) == second_expiration
        assert await service.set_if_value(key, "later-request", "recorded", ex=120) is True
        assert await client.get(key) == "recorded"
        assert await client.pexpiretime(key) > second_expiration
        assert 0 < await client.pttl(key) <= 120_000
        assert await service.delete_if_value(key, "later-request") is False


@pytest.mark.asyncio
async def test_exhausted_pool_does_not_mark_redis_unavailable():
    client = AsyncMock()
    reserve = AsyncMock(side_effect=MaxConnectionsError("Pool exhausted"))
    increment = AsyncMock(side_effect=[MaxConnectionsError("Pool exhausted"), [1, 60]])
    client.register_script = MagicMock(side_effect=[reserve, increment])
    service = RedisService(client, None)

    assert await service.set_if_absent("view", "token", ex=120) is None
    assert service.is_available
    assert await service.fixed_window_increment("auth-counter", 60) is None
    assert service.is_available
    result = await service.fixed_window_increment("auth-counter", 60)
    assert result is not None
    assert result.count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("strict_rate", [False, True], ids=["transition-write", "rate-write"])
@pytest.mark.parametrize(
    ("probe_failure", "confirmed"),
    [
        (RedisTimeoutError("PING timed out"), True),
        (RedisConnectionError("connection refused"), True),
        (AuthenticationError("bad credentials"), False),
        (AuthorizationError("permission denied"), False),
        (MaxConnectionsError("pool full"), False),
        (MaxClientsReachedError("server full"), False),
        (NoPermissionError("PING denied"), False),
        (BusyLoadingError("server loading"), False),
    ],
)
async def test_probe_classifies_outage_after_ambiguous_zip_write(strict_rate: bool, probe_failure: Exception, confirmed: bool, monkeypatch: pytest.MonkeyPatch) -> None:
    settings = RedisSettings(redis_url="redis://redis.invalid:6379/1")
    client = MagicMock()
    single = client.client.return_value.__aenter__.return_value
    write = AsyncMock(side_effect=RedisTimeoutError("write response timed out"))
    client.register_script.return_value = write
    service = RedisService(client, None, settings=settings)

    with pytest.raises(ZipAdmissionUnavailableError) as write_failure:
        if strict_rate:
            await service.zip_admission_fixed_window("rate", 60)
        else:
            await service.zip_admission_transition(("state", "closed"), "acquire")
    assert not write_failure.value.confirmed_outage
    keys, args = (("rate",), (60,)) if strict_rate else (("state", "closed"), ("acquire",))
    write.assert_awaited_once_with(keys=keys, args=args, client=single)
    with pytest.raises(ZipAdmissionUnavailableError) as backoff:
        await service.zip_admission_fixed_window("rate", 60)
    assert not backoff.value.confirmed_outage

    probe = AsyncMock()
    probe.ping.side_effect = probe_failure
    monkeypatch.setattr(service, "_next_reconnect_at", 0.0)
    with (
        patch("viewport.services.redis_service.ConnectionPool.from_url"),
        patch("viewport.services.redis_service.Redis", return_value=probe),
    ):
        with pytest.raises(ZipAdmissionUnavailableError) as outage:
            await service.zip_admission_transition(("state", "closed"), "acquire")
        assert outage.value.confirmed_outage is confirmed
    probe.ping.assert_awaited_once()
    write.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("strict_rate", [False, True], ids=["transition", "rate"])
@pytest.mark.parametrize(
    "failure",
    [
        MaxConnectionsError("pool full"),
        MaxClientsReachedError("server full"),
        AuthenticationError("authentication failed"),
        AuthorizationError("authorization failed"),
        BusyLoadingError("server loading"),
        NoPermissionError("EVALSHA denied"),
        ResponseError("Lua failed"),
    ],
)
async def test_zip_rejects_nontransport_failure_without_disabling_shared_client(strict_rate: bool, failure: Exception) -> None:
    client = MagicMock()
    client.get = AsyncMock(return_value="still available")
    if isinstance(failure, (MaxConnectionsError, MaxClientsReachedError, AuthenticationError, AuthorizationError, BusyLoadingError)):
        client.client.return_value.__aenter__.side_effect = failure
    else:
        client.register_script.return_value = AsyncMock(side_effect=failure)
    service = RedisService(client, None)

    with pytest.raises(ZipAdmissionUnavailableError) as rejection:
        if strict_rate:
            await service.zip_admission_fixed_window("rate", 60)
        else:
            await service.zip_admission_transition(("state", "closed"), "acquire")
    assert not rejection.value.confirmed_outage
    assert await service.get("other-operation") == "still available"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure", "confirmed"),
    [
        (RedisConnectionError("connection refused"), True),
        (RedisTimeoutError("PING timed out"), True),
        (MaxConnectionsError("pool full"), False),
        (MaxClientsReachedError("server full"), False),
        (AuthenticationError("bad credentials"), False),
        (AuthorizationError("permission denied"), False),
        (NoPermissionError("PING denied"), False),
    ],
)
async def test_startup_classifies_only_transport_failure_as_outage(failure: Exception, confirmed: bool, monkeypatch: pytest.MonkeyPatch) -> None:
    probe = AsyncMock()
    probe.ping.side_effect = failure
    with (
        patch("viewport.services.redis_service.ConnectionPool.from_url"),
        patch("viewport.services.redis_service.Redis", return_value=probe),
    ):
        service = await RedisService.create(RedisSettings(redis_url="redis://redis.invalid:6379/1"))
    monkeypatch.setattr(service, "_next_reconnect_at", float("inf"))  # Observe startup without a follow-up probe.

    with pytest.raises(ZipAdmissionUnavailableError) as rejection:
        await service.zip_admission_fixed_window("rate", 60)
    assert rejection.value.confirmed_outage is confirmed


@pytest.mark.asyncio
async def test_zip_rate_write_with_lost_response_is_not_replayed_and_recovers(valkey_container: str, monkeypatch: pytest.MonkeyPatch) -> None:
    service = await RedisService.create(RedisSettings(redis_url=valkey_container))
    key = f"zip-rate:test:{uuid4()}"
    send = Redis._send_command_parse_response
    response_lost = False

    async def lose_first_increment_response(client: Redis, connection: AbstractConnection, command: str, *args: object, **kwargs: object) -> object:
        nonlocal response_lost
        result = await send(client, connection, command, *args, **kwargs)
        if command == "EVALSHA" and key in args and not response_lost:
            response_lost = True
            raise RedisTimeoutError("increment applied but response lost")
        return result

    try:
        with monkeypatch.context() as patcher:
            patcher.setattr(Redis, "_send_command_parse_response", lose_first_increment_response)
            with pytest.raises(ZipAdmissionUnavailableError) as rejection:
                await service.zip_admission_fixed_window(key, 60)
        assert not rejection.value.confirmed_outage
        assert not service.is_available

        async with Redis.from_url(valkey_container, decode_responses=True) as observer:
            assert await observer.get(key) == "1"

        monkeypatch.setattr(service, "_next_reconnect_at", 0.0)
        result = await service.zip_admission_fixed_window(key, 60)
        assert result.count == 2
        assert 0 < result.retry_after <= 60
        assert service.is_available
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_ambiguous_zip_acquire_releases_token_during_redis_cooldown(valkey_container: str, monkeypatch: pytest.MonkeyPatch) -> None:
    service = await RedisService.create(RedisSettings(redis_url=valkey_container))
    ledger = f"zip-admission:test:{{{uuid4().hex}}}"
    admission = ZipAdmission(service, namespace=ledger)
    send = Redis._send_command_parse_response
    transitions: list[str] = []

    async def lose_acquire_response(client: Redis, connection: AbstractConnection, command: str, *args: object, **kwargs: object) -> object:
        result = await send(client, connection, command, *args, **kwargs)
        if command == "EVALSHA" and ledger in args:
            if "acquire" in args:
                assert result == "ok"
                transitions.append("acquire")
                raise RedisTimeoutError("acquire applied but response lost")
            if "release" in args:
                assert result == "ok"
                transitions.append("release")
        return result

    try:
        with monkeypatch.context() as patcher:
            patcher.setattr(Redis, "_send_command_parse_response", lose_acquire_response)
            with pytest.raises(ZipAdmissionError) as rejection:
                await admission.acquire(ZipIdentity("owner", "owner-a"))
        assert rejection.value.status_code == 503
        assert transitions == ["acquire", "release"]
        assert not service.is_available
        with pytest.raises(ZipAdmissionUnavailableError) as blocked:
            await service.zip_admission_fixed_window(f"{ledger}:rate", 60)
        assert not blocked.value.confirmed_outage
        with pytest.raises(ZipAdmissionUnavailableError):
            await service.zip_admission_transition((ledger,), "release", "", "")
        async with Redis.from_url(valkey_container) as observer:
            assert await observer.get(ledger) is None
    finally:
        await service.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancelled", [False, True], ids=["transport-timeout", "request-cancelled"])
async def test_cleanup_blocks_late_zip_acquire_on_another_connection(valkey_container: str, monkeypatch: pytest.MonkeyPatch, cancelled: bool) -> None:
    settings = RedisSettings(redis_url=valkey_container)
    service = await RedisService.create(settings)
    other_service = await RedisService.create(settings)
    ledger = f"zip-admission:test:{{{uuid4().hex}}}"
    admission = ZipAdmission(service, namespace=ledger)
    other_admission = ZipAdmission(other_service, namespace=ledger)
    identity = ZipIdentity("owner", "target-owner")
    ticket = uuid4()
    send = Redis._send_command_parse_response
    delayed_command: tuple[object, ...] | None = None
    acquire_delayed = asyncio.Event()

    async def delay_acquire(client: Redis, connection: AbstractConnection, command: str, *args: object, **kwargs: object) -> object:
        nonlocal delayed_command
        if command == "EVALSHA" and ledger in args and "acquire" in args and ticket.hex in args and delayed_command is None:
            # Hold the complete command outside the socket to force server execution after cleanup.
            delayed_command = args
            if cancelled:
                acquire_delayed.set()
                await asyncio.Future()
            raise RedisTimeoutError("acquire response timed out")
        return await send(client, connection, command, *args, **kwargs)

    try:
        other_lease = await other_admission.acquire(ZipIdentity("owner", "unrelated-owner"))
        assert not await admission.preflight(identity, ticket)
        with monkeypatch.context() as patcher:
            patcher.setattr(Redis, "_send_command_parse_response", delay_acquire)
            if cancelled:
                async with asyncio.TaskGroup() as group:
                    acquire = group.create_task(admission.acquire(identity, ticket))
                    async with asyncio.timeout(1):
                        await acquire_delayed.wait()
                    acquire.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await acquire
            else:
                with pytest.raises(ZipAdmissionError) as rejection:
                    await admission.acquire(identity, ticket)
                assert rejection.value.status_code == 503

        assert delayed_command is not None
        async with Redis.from_url(valkey_container, decode_responses=True) as observer:
            before = await observer.get(ledger)
            assert await observer.execute_command(*delayed_command) == "invalid"
            assert await observer.get(ledger) == before
        # The old token cannot consume its reservation; a new token still can.
        replacement_lease = await other_admission.acquire(identity, ticket)
        assert await other_lease.renew()
        await replacement_lease.release()
        await other_lease.release()
    finally:
        await service.close()
        await other_service.close()


@pytest.mark.asyncio
async def test_zip_rate_lua_error_keeps_real_shared_client_available(valkey_container: str) -> None:
    service = await RedisService.create(RedisSettings(redis_url=valkey_container))
    key = f"zip-rate:test:{uuid4()}"
    try:
        assert await service.set(key, "not a counter", ex=60)
        with pytest.raises(ZipAdmissionUnavailableError) as rejection:
            await service.zip_admission_fixed_window(key, 60)
        assert not rejection.value.confirmed_outage
        assert await service.get(key) == "not a counter"
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_valkey_maxclients_rejects_zip_without_confirming_outage(valkey_container: str, monkeypatch: pytest.MonkeyPatch) -> None:
    settings = RedisSettings(redis_url=valkey_container)
    key = f"zip-rate:test:{uuid4()}"
    async with Redis.from_url(valkey_container, decode_responses=True) as admin, Redis.from_url(valkey_container) as client:
        maxclients = (await admin.config_get("maxclients"))["maxclients"]
        runtime = RedisService(client, None)
        startup = None
        try:
            await admin.config_set("maxclients", 1)
            # admin holds the one slot, and neither of these services has a connected socket.
            with pytest.raises(ZipAdmissionUnavailableError) as rejected:
                await runtime.zip_admission_fixed_window(key, 60)
            assert isinstance(rejected.value.__cause__, MaxClientsReachedError)
            assert not rejected.value.confirmed_outage
            assert runtime.is_available

            startup = await RedisService.create(settings)
            assert not startup.is_available
            with pytest.raises(ZipAdmissionUnavailableError) as unavailable:
                await startup.zip_admission_fixed_window(key, 60)
            assert not unavailable.value.confirmed_outage

            await admin.config_set("maxclients", maxclients)
            assert (await runtime.zip_admission_fixed_window(key, 60)).count == 1
            monkeypatch.setattr(startup, "_next_reconnect_at", 0.0)
            assert (await startup.zip_admission_fixed_window(key, 60)).count == 2
        finally:
            try:
                if startup is not None:
                    await startup.close()
            finally:
                await admin.config_set("maxclients", maxclients)


class TestRedisSettings:
    """Tests for RedisSettings configuration."""

    def test_default_settings_fields(self):
        """Test that RedisSettings has expected fields with defaults."""
        settings = RedisSettings()
        # Don't check redis_url as it can be overridden by env/fixtures
        assert settings.redis_max_connections == 20
        assert settings.redis_socket_connect_timeout == 1.0
        assert settings.redis_socket_timeout == 1.0
        assert settings.redis_retry_on_timeout is True
        assert settings.redis_decode_responses is True


class TestRedisServiceCreate:
    """Tests for RedisService.create() factory method."""

    @pytest.mark.asyncio
    async def test_create_successful_connection(self):
        """Test successful Redis connection."""
        with (
            patch("viewport.services.redis_service.ConnectionPool.from_url") as _mock_pool,
            patch("viewport.services.redis_service.Redis") as mock_redis_class,
        ):
            mock_client = AsyncMock()
            mock_client.ping = AsyncMock()
            mock_redis_class.return_value = mock_client

            service = await RedisService.create()

            assert service.is_available is True
            mock_client.ping.assert_called_once()

    @pytest.mark.asyncio
    async def test_create_with_redis_error_degrades_gracefully(self):
        """Test graceful degradation when Redis is unavailable."""
        with (
            patch("viewport.services.redis_service.ConnectionPool.from_url") as _mock_pool,
            patch("viewport.services.redis_service.Redis") as mock_redis_class,
        ):
            mock_client = AsyncMock()
            mock_client.ping = AsyncMock(side_effect=RedisError("Connection refused"))
            mock_redis_class.return_value = mock_client

            service = await RedisService.create()

            assert service.is_available is False
            mock_client.aclose.assert_awaited_once_with(close_connection_pool=True)

    @pytest.mark.asyncio
    async def test_create_with_generic_exception_degrades_gracefully(self):
        """Test graceful degradation on generic exception."""
        with patch("viewport.services.redis_service.ConnectionPool.from_url") as mock_pool:
            mock_pool.side_effect = Exception("Network error")

            service = await RedisService.create()

            assert service.is_available is False

    @pytest.mark.asyncio
    @pytest.mark.parametrize("startup_error", [RedisError("connection refused"), RuntimeError("unexpected startup failure")])
    async def test_create_still_degrades_when_failed_client_cleanup_raises(self, startup_error: Exception):
        mock_client = AsyncMock()
        mock_client.ping = AsyncMock(side_effect=startup_error)
        mock_client.aclose = AsyncMock(side_effect=RuntimeError("cleanup failed"))

        with (
            patch("viewport.services.redis_service.ConnectionPool.from_url"),
            patch("viewport.services.redis_service.Redis", return_value=mock_client),
        ):
            service = await RedisService.create()

        assert service.is_available is False
        mock_client.aclose.assert_awaited_once_with(close_connection_pool=True)


class TestRedisServiceOperations:
    """Tests for RedisService operations."""

    @pytest.mark.asyncio
    async def test_get_returns_none_when_unavailable(self):
        """Test get returns None when Redis is unavailable."""
        service = RedisService(None, None, available=False)
        result = await service.get("key")
        assert result is None

    @pytest.mark.asyncio
    async def test_get_returns_value(self):
        """Test get returns cached value."""
        mock_client = AsyncMock()
        mock_client.get = AsyncMock(return_value="cached_value")
        service = RedisService(mock_client, None, available=True)

        result = await service.get("test_key")

        assert result == "cached_value"
        mock_client.get.assert_called_once_with("test_key")

    @pytest.mark.asyncio
    async def test_get_handles_redis_error(self):
        """Test get returns None on Redis error."""
        mock_client = AsyncMock()
        mock_client.get = AsyncMock(side_effect=RedisError("Timeout"))
        service = RedisService(mock_client, None, available=True)

        result = await service.get("test_key")

        assert result is None

    @pytest.mark.asyncio
    async def test_set_returns_false_when_unavailable(self):
        """Test set returns False when Redis is unavailable."""
        service = RedisService(None, None, available=False)
        result = await service.set("key", "value")
        assert result is False

    @pytest.mark.asyncio
    async def test_set_success(self):
        """Test successful set operation."""
        mock_client = AsyncMock()
        mock_client.set = AsyncMock()
        service = RedisService(mock_client, None, available=True)

        result = await service.set("key", "value", ex=3600)

        assert result is True
        mock_client.set.assert_called_once_with("key", "value", ex=3600)

    @pytest.mark.asyncio
    async def test_mget_returns_empty_dict_when_unavailable(self):
        """Test mget returns empty dict when Redis is unavailable."""
        service = RedisService(None, None, available=False)
        result = await service.mget(["key1", "key2"])
        assert result == {}

    @pytest.mark.asyncio
    async def test_mget_returns_only_found_keys(self):
        """Test mget returns only keys that exist."""
        mock_client = AsyncMock()
        mock_client.mget = AsyncMock(return_value=["value1", None, "value3"])
        service = RedisService(mock_client, None, available=True)

        result = await service.mget(["key1", "key2", "key3"])

        assert result == {"key1": "value1", "key3": "value3"}

    @pytest.mark.asyncio
    async def test_delete_returns_zero_when_unavailable(self):
        """Test delete returns 0 when Redis is unavailable."""
        service = RedisService(None, None, available=False)
        result = await service.delete("key")
        assert result == 0

    @pytest.mark.asyncio
    async def test_delete_success(self):
        """Test successful delete operation."""
        mock_client = AsyncMock()
        mock_client.delete = AsyncMock(return_value=2)
        service = RedisService(mock_client, None, available=True)

        result = await service.delete("key1", "key2")

        assert result == 2
        mock_client.delete.assert_called_once_with("key1", "key2")

    @pytest.mark.asyncio
    async def test_fixed_window_increment_returns_count_and_ttl(self):
        mock_client = AsyncMock()
        script = AsyncMock(return_value=[3, 42])
        mock_client.register_script = MagicMock(return_value=script)
        service = RedisService(mock_client, None, available=True)

        result = await service.fixed_window_increment("auth-limit:key", 60)

        assert result is not None
        assert result.count == 3
        assert result.retry_after == 42
        mock_client.register_script.assert_called_once_with(FIXED_WINDOW_INCREMENT_SCRIPT)
        script.assert_awaited_once_with(keys=("auth-limit:key",), args=(60,), client=mock_client)

    @pytest.mark.asyncio
    async def test_fixed_window_increment_reuses_registered_script(self):
        mock_client = AsyncMock()
        script = AsyncMock(side_effect=([1, 60], [2, 59]))
        mock_client.register_script = MagicMock(return_value=script)
        service = RedisService(mock_client, None, available=True)

        await service.fixed_window_increment("auth-limit:ip", 60)
        await service.fixed_window_increment("auth-limit:scope", 60)

        mock_client.register_script.assert_called_once_with(FIXED_WINDOW_INCREMENT_SCRIPT)
        assert script.await_count == 2

    @pytest.mark.asyncio
    async def test_fixed_window_increment_returns_none_when_unavailable(self):
        service = RedisService(None, None, available=False)

        assert await service.fixed_window_increment("auth-limit:key", 60) is None

    @pytest.mark.asyncio
    async def test_fixed_window_increment_defensively_handles_missing_client(self):
        service = RedisService(None, None, available=True)

        with patch.object(RedisService, "is_available", new_callable=PropertyMock, return_value=True):
            result = await service.fixed_window_increment("auth-limit:key", 60)

        assert result is None

    @pytest.mark.asyncio
    async def test_fixed_window_increment_recovers_after_degraded_startup(self):
        settings = RedisSettings(redis_url="redis://redis.invalid:6379/1")
        recovered_client = AsyncMock()
        recovered_script = AsyncMock(return_value=[1, 60])
        recovered_client.register_script = MagicMock(return_value=recovered_script)
        replacement = RedisService(recovered_client, MagicMock(), available=True, settings=settings)
        service = RedisService(None, None, available=False, settings=settings)
        service._fixed_window_script = AsyncMock()

        with patch.object(RedisService, "create", new=AsyncMock(return_value=replacement)) as create:
            result = await service.fixed_window_increment("auth-limit:key", 60)

        assert result is not None
        assert result.count == 1
        assert service.is_available is True
        create.assert_awaited_once_with(settings)
        recovered_client.register_script.assert_called_once_with(FIXED_WINDOW_INCREMENT_SCRIPT)
        recovered_script.assert_awaited_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("error", [RedisError("script failed"), NoPermissionError("EVALSHA denied"), MaxClientsReachedError("server full"), AuthenticationError("bad credentials")])
    async def test_fixed_window_command_failure_leaves_shared_client_available(self, error: Exception) -> None:
        mock_client = AsyncMock()
        mock_client.get.return_value = "still available"
        script = AsyncMock(side_effect=error)
        mock_client.register_script = MagicMock(return_value=script)
        service = RedisService(mock_client, None, available=True)

        assert await service.fixed_window_increment("auth-limit:key", 60) is None
        assert await service.get("other-operation") == "still available"

    @pytest.mark.asyncio
    async def test_fixed_window_increment_returns_none_on_invalid_script_result(self):
        mock_client = AsyncMock()
        script = AsyncMock(return_value=[1])
        mock_client.register_script = MagicMock(return_value=script)
        service = RedisService(mock_client, None, available=True)

        assert await service.fixed_window_increment("auth-limit:key", 60) is None
        assert service.is_available is True

    @pytest.mark.asyncio
    async def test_reconnect_cooldown_is_armed_before_network_attempt(self):
        settings = RedisSettings(redis_url="redis://redis.invalid:6379/1")
        service = RedisService(None, None, available=False, settings=settings)
        create_started = asyncio.Event()
        release_create = asyncio.Event()

        async def delayed_create(_settings: RedisSettings) -> RedisService:
            create_started.set()
            await release_create.wait()
            return RedisService(None, None, available=False, settings=settings)

        create = AsyncMock(side_effect=delayed_create)
        with patch.object(RedisService, "create", new=create):
            first = asyncio.create_task(service._reconnect_if_due())
            await create_started.wait()
            second = asyncio.create_task(service.zip_admission_fixed_window("rate", 60))
            await asyncio.sleep(0)
            second_finished_before_network = second.done()
            release_create.set()
            await first
            with pytest.raises(ZipAdmissionUnavailableError) as rejection:
                await second

        assert second_finished_before_network is True
        assert not rejection.value.confirmed_outage
        create.assert_awaited_once_with(settings)

    @pytest.mark.asyncio
    async def test_reconnect_returns_immediately_when_service_is_already_available(self):
        settings = RedisSettings(redis_url="redis://redis.invalid:6379/1")
        service = RedisService(AsyncMock(), None, available=True, settings=settings)

        with patch.object(RedisService, "create", new=AsyncMock()) as create:
            await service._reconnect_if_due()

        create.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_successful_reconnect_survives_stale_client_close_failure(self):
        settings = RedisSettings(redis_url="redis://redis.invalid:6379/1")
        stale_client = AsyncMock()
        stale_client.aclose = AsyncMock(side_effect=RuntimeError("stale close failed"))
        recovered_client = AsyncMock()
        replacement = RedisService(recovered_client, MagicMock(), available=True, settings=settings)
        service = RedisService(stale_client, MagicMock(), available=False, settings=settings)

        with patch.object(RedisService, "create", new=AsyncMock(return_value=replacement)):
            await service._reconnect_if_due()

        assert service.is_available is True
        assert service._client is recovered_client
        stale_client.aclose.assert_awaited_once_with(close_connection_pool=True)

    @pytest.mark.asyncio
    async def test_fixed_window_increment_rejects_non_positive_window(self):
        mock_client = AsyncMock()
        service = RedisService(mock_client, None, available=True)

        with pytest.raises(ValueError, match="window_seconds must be positive"):
            await service.fixed_window_increment("auth-limit:key", 0)

    @pytest.mark.asyncio
    async def test_sunion_returns_empty_set_when_unavailable(self):
        """Test sunion returns empty set when Redis is unavailable."""
        service = RedisService(None, None, available=False)
        result = await service.sunion("key1", "key2")
        assert result == set()

    @pytest.mark.asyncio
    async def test_sunion_success(self):
        """Test successful sunion operation."""
        mock_client = AsyncMock()
        mock_client.sunion = AsyncMock(return_value={"member1", "member2"})
        service = RedisService(mock_client, None, available=True)

        result = await service.sunion("set1", "set2")

        assert result == {"member1", "member2"}


class TestRedisServicePipeline:
    """Tests for RedisService pipeline operations."""

    @pytest.mark.asyncio
    async def test_pipeline_returns_noop_when_unavailable(self):
        """Test pipeline returns NoOp context when Redis is unavailable."""
        service = RedisService(None, None, available=False)

        async with service.pipeline() as pipe:
            pipe.set("key", "value")
            result = await pipe.execute()

        assert result == []

    @pytest.mark.asyncio
    async def test_pipeline_executes_commands(self):
        """Test pipeline executes batched commands."""
        mock_client = AsyncMock()
        mock_pipeline = AsyncMock()
        mock_pipeline.__aenter__ = AsyncMock(return_value=mock_pipeline)
        mock_pipeline.__aexit__ = AsyncMock(return_value=None)
        mock_pipeline.set = MagicMock()
        mock_pipeline.execute = AsyncMock(return_value=["OK", "OK"])
        mock_client.pipeline = MagicMock(return_value=mock_pipeline)
        service = RedisService(mock_client, None, available=True)

        async with service.pipeline() as pipe:
            pipe.set("key1", "value1", ex=3600)
            pipe.set("key2", "value2", ex=3600)
            result = await pipe.execute()

        assert result == ["OK", "OK"]
        assert mock_pipeline.set.call_count == 2

    @pytest.mark.asyncio
    async def test_pipeline_context_methods(self):
        """Test all PipelineContext methods work correctly."""
        mock_client = AsyncMock()
        mock_pipeline = AsyncMock()
        mock_pipeline.__aenter__ = AsyncMock(return_value=mock_pipeline)
        mock_pipeline.__aexit__ = AsyncMock(return_value=None)
        mock_pipeline.get = MagicMock()
        mock_pipeline.delete = MagicMock()
        mock_pipeline.sadd = MagicMock()
        mock_pipeline.srem = MagicMock()
        mock_pipeline.expire = MagicMock()
        mock_pipeline.zadd = MagicMock()
        mock_pipeline.zremrangebyscore = MagicMock()
        mock_pipeline.zcount = MagicMock()
        mock_pipeline.execute = AsyncMock(return_value=[])
        mock_client.pipeline = MagicMock(return_value=mock_pipeline)
        service = RedisService(mock_client, None, available=True)

        async with service.pipeline() as pipe:
            pipe.get("key1")
            pipe.delete("key2", "key3")
            pipe.sadd("set1", "member1", "member2")
            pipe.srem("set2", "member3")
            pipe.expire("key4", 3600)
            pipe.zadd("sorted1", {"member4": 12.0})
            pipe.zremrangebyscore("sorted1", 0, 4)
            pipe.zcount("sorted1", 5, 12)
            await pipe.execute()

        mock_pipeline.get.assert_called_once_with("key1")
        mock_pipeline.delete.assert_called_once_with("key2", "key3")
        mock_pipeline.sadd.assert_called_once_with("set1", "member1", "member2")
        mock_pipeline.srem.assert_called_once_with("set2", "member3")
        mock_pipeline.expire.assert_called_once_with("key4", 3600)
        mock_pipeline.zadd.assert_called_once_with("sorted1", {"member4": 12.0})
        mock_pipeline.zremrangebyscore.assert_called_once_with("sorted1", 0, 4)
        mock_pipeline.zcount.assert_called_once_with("sorted1", 5, 12)


class TestNoOpPipelineContext:
    """Tests for _NoOpPipelineContext."""

    @pytest.mark.asyncio
    async def test_all_methods_return_self(self):
        """Test all pipeline methods return self for chaining."""
        ctx = _NoOpPipelineContext()

        assert ctx.set("k", "v") is ctx
        assert ctx.get("k") is ctx
        assert ctx.delete("k") is ctx
        assert ctx.sadd("k", "m") is ctx
        assert ctx.srem("k", "m") is ctx
        assert ctx.expire("k", 60) is ctx
        assert ctx.zadd("k", {"m": 1.0}) is ctx
        assert ctx.zremrangebyscore("k", 0, 1) is ctx
        assert ctx.zcount("k", 0, 1) is ctx

    @pytest.mark.asyncio
    async def test_execute_returns_empty_list(self):
        """Test execute returns empty list."""
        ctx = _NoOpPipelineContext()
        result = await ctx.execute()
        assert result == []


class TestModuleLevelFunctions:
    """Tests for module-level getter/setter functions."""

    def test_get_set_redis_service(self, monkeypatch):
        """Test get/set redis service instance."""
        from viewport.services import redis_service

        # Restore the service owned by the session-scoped app client after this test.
        monkeypatch.setattr(redis_service, "_redis_service_instance", None)
        mock_service = MagicMock()

        redis_service.set_redis_service(mock_service)
        assert redis_service.get_redis_service() is mock_service

        redis_service.set_redis_service(None)
        assert redis_service.get_redis_service() is None


class TestRedisServiceClose:
    """Tests for RedisService.close()."""

    @pytest.mark.asyncio
    async def test_close_cleans_up_resources(self):
        """Test close properly cleans up resources."""
        mock_client = AsyncMock()
        mock_client.aclose = AsyncMock()
        service = RedisService(mock_client, MagicMock(), available=True)

        await service.close()

        mock_client.aclose.assert_called_once_with(close_connection_pool=True)
        assert service.is_available is False
        assert service._client is None

    @pytest.mark.asyncio
    async def test_set_handles_redis_error(self):
        """Test set returns False on Redis error."""
        mock_client = AsyncMock()
        mock_client.set = AsyncMock(side_effect=RedisError("Connection failed"))
        service = RedisService(mock_client, None, available=True)

        result = await service.set("key", "value")

        assert result is False

    @pytest.mark.asyncio
    async def test_mget_handles_redis_error(self):
        """Test mget returns empty dict on Redis error."""
        mock_client = AsyncMock()
        mock_client.mget = AsyncMock(side_effect=RedisError("Timeout"))
        service = RedisService(mock_client, None, available=True)

        result = await service.mget(["key1", "key2"])

        assert result == {}

    @pytest.mark.asyncio
    async def test_delete_handles_redis_error(self):
        """Test delete returns 0 on Redis error."""
        mock_client = AsyncMock()
        mock_client.delete = AsyncMock(side_effect=RedisError("Connection lost"))
        service = RedisService(mock_client, None, available=True)

        result = await service.delete("key1", "key2")

        assert result == 0

    @pytest.mark.asyncio
    async def test_sadd_returns_zero_when_no_members(self):
        """Test sadd returns 0 when no members provided."""
        mock_client = AsyncMock()
        service = RedisService(mock_client, None, available=True)

        result = await service.sadd("key")

        assert result == 0

    @pytest.mark.asyncio
    async def test_sadd_handles_redis_error(self):
        """Test sadd returns 0 on Redis error."""
        mock_client = AsyncMock()
        mock_client.sadd = AsyncMock(side_effect=RedisError("Set add failed"))
        service = RedisService(mock_client, None, available=True)

        result = await service.sadd("key", "member1", "member2")

        assert result == 0

    @pytest.mark.asyncio
    async def test_sunion_returns_empty_when_no_keys(self):
        """Test sunion returns empty set when no keys provided."""
        mock_client = AsyncMock()
        service = RedisService(mock_client, None, available=True)

        result = await service.sunion()

        assert result == set()

    @pytest.mark.asyncio
    async def test_sunion_handles_redis_error(self):
        """Test sunion returns empty set on Redis error."""
        mock_client = AsyncMock()
        mock_client.sunion = AsyncMock(side_effect=RedisError("Union failed"))
        service = RedisService(mock_client, None, available=True)

        result = await service.sunion("set1", "set2")

        assert result == set()

    @pytest.mark.asyncio
    async def test_close_handles_already_closed(self):
        """Test close handles already closed state."""
        service = RedisService(None, None, available=False)
        # Should not raise
        await service.close()
        assert service.is_available is False

    @pytest.mark.asyncio
    async def test_close_handles_exception(self):
        """Test close handles exception during aclose."""
        mock_client = AsyncMock()
        mock_client.aclose = AsyncMock(side_effect=Exception("Close failed"))
        service = RedisService(mock_client, MagicMock(), available=True)

        # Should not raise
        await service.close()

        # Should still clean up
        assert service._client is None
        assert service.is_available is False

    @pytest.mark.asyncio
    async def test_ping_when_unavailable(self):
        """Test ping returns False when service unavailable."""
        service = RedisService(None, None, available=False)

        result = await service.ping()

        assert result is False

    @pytest.mark.asyncio
    async def test_ping_success(self):
        """Test ping returns True on successful ping."""
        mock_client = AsyncMock()
        mock_client.ping = AsyncMock(return_value=True)
        service = RedisService(mock_client, None, available=True)

        result = await service.ping()

        assert result is True

    @pytest.mark.asyncio
    async def test_ping_handles_redis_error(self):
        """Test ping returns False on Redis error."""
        mock_client = AsyncMock()
        mock_client.ping = AsyncMock(side_effect=RedisError("Ping failed"))
        service = RedisService(mock_client, None, available=True)

        result = await service.ping()

        assert result is False

    @pytest.mark.asyncio
    async def test_sadd_success(self):
        """Test sadd returns count on success."""
        mock_client = AsyncMock()
        mock_client.sadd = AsyncMock(return_value=2)
        service = RedisService(mock_client, None, available=True)

        result = await service.sadd("key", "member1", "member2")

        assert result == 2

    @pytest.mark.asyncio
    async def test_coerce_text_with_bytes(self):
        """Test _coerce_text handles bytes."""
        result = RedisService._coerce_text(b"test_value")
        assert result == "test_value"

    @pytest.mark.asyncio
    async def test_coerce_text_with_str(self):
        """Test _coerce_text handles str."""
        result = RedisService._coerce_text("test_value")
        assert result == "test_value"

    @pytest.mark.asyncio
    async def test_coerce_text_with_other_type(self):
        """Test _coerce_text handles other types."""
        result = RedisService._coerce_text(123)
        assert result == "123"

    @pytest.mark.asyncio
    async def test_coerce_text_with_none(self):
        """Test _coerce_text handles None."""
        result = RedisService._coerce_text(None)
        assert result is None
