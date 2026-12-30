"""A bounded admission ledger, mutated in one Valkey operation using server time."""

ZIP_ADMISSION_SCRIPT = """
local op, id, token = ARGV[1], ARGV[2], ARGV[3]
local groups = cjson.decode(ARGV[4])
local fingerprint = ARGV[5]
local lease_ms, reserve_ms, idle_ms, max_wait_ms = tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8]), tonumber(ARGV[9])
local queue_limit, max_unknown = tonumber(ARGV[10]), tonumber(ARGV[11])
local download_limit, download_window = tonumber(ARGV[12]), tonumber(ARGV[13])
local issued, unknown, rate, abort, queue_rate = KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[6]
local probe_binding = ARGV[14]
local abort_ms = tonumber(ARGV[15])
local marker_ttl = math.max(max_wait_ms, 2 * reserve_ms)
local guarded_token = abort ~= KEYS[1]
if op == 'acquire' and guarded_token and redis.call('EXISTS', abort) == 1 then return 'invalid' end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local raw = redis.call('GET', KEYS[1])
local state = raw and cjson.decode(raw) or {active = {}, waiting = {}}
local active, waiting = {}, {}
local count, queued = {}, {}
local dirty = false
local function add(counts, policy)
    for _, group in ipairs(policy) do counts[group.key] = (counts[group.key] or 0) + 1 end
end
local function blocked(counts, policy, cap)
    for _, group in ipairs(policy) do
        if (counts[group.key] or 0) >= group[cap] then
            return group.busy and 'busy' or 'limited'
        end
    end
    return nil
end
local reservation, position, lease
for _, item in ipairs(state.active) do
    if item.expires > now then
        table.insert(active, item)
        add(count, item.groups)
        if id ~= '' and item.id == id then reservation = #active end
        if token ~= '' and item.token == token then lease = #active end
    else dirty = true end
end
for _, item in ipairs(state.waiting) do
    if item.expires > now then
        table.insert(waiting, item)
        add(queued, item.groups)
        if item.id == id then position = #waiting end
    else dirty = true end
end
local keys = {}
for _, group in ipairs(groups) do table.insert(keys, group.key) end
local identity = table.concat(keys, '/') .. '/' .. fingerprint
-- Issued history follows the UUID, not the presented caller or target. It has
-- its own TTL and never counts against the active ledger or another caller.
local function mark_issued()
    redis.call('SET', issued, '1', 'PX', marker_ttl)
end
local function has_unknown_marker()
    local expires = redis.call('ZSCORE', unknown, id)
    return expires and tonumber(expires) > now
end
local function rate_retry(key, limit, consume)
    if tonumber(redis.call('GET', key) or '0') >= limit then
        return math.max(1, redis.call('TTL', key))
    end
    if not consume then return nil end
    local count = redis.call('INCR', key)
    if count == 1 or redis.call('TTL', key) < 0 then redis.call('EXPIRE', key, download_window) end
    return nil
end
if op == 'release' and not lease then
    if guarded_token then redis.call('SET', abort, '1', 'PX', abort_ms) end
    return 'invalid'
end
local function run()
    if op == 'renew' or op == 'release' then
        if not lease then return 'invalid' end
        if op == 'renew' then active[lease].expires = now + lease_ms
        else table.remove(active, lease) end
        dirty = true
        return 'ok'
    end
    if op == 'acquire' and lease then
        if active[lease].identity ~= identity then return 'invalid' end
        return 'ok'
    end
    if op == 'probe' then
        return reservation and active[reservation].probe_binding == probe_binding and 'ok' or 'invalid'
    end
    if reservation and active[reservation].identity ~= identity or position and waiting[position].identity ~= identity then return 'invalid_issued' end
    local known = reservation or position or id ~= '' and redis.call('EXISTS', issued) == 1
    if op == 'cancel' then
        if known then mark_issued()
        else
            if not has_unknown_marker() then
                redis.call('ZREMRANGEBYSCORE', unknown, '-inf', now)
                if redis.call('ZCARD', unknown) >= max_unknown then return 'busy' end
            end
            redis.call('ZADD', unknown, now + marker_ttl, id)
            redis.call('PEXPIRE', unknown, marker_ttl)
        end
        if reservation then table.remove(active, reservation) end
        if position then table.remove(waiting, position) end
        dirty = dirty or reservation ~= nil or position ~= nil
        return known and 'cancelled_issued' or 'cancelled_unknown'
    end
    if id ~= '' and not (reservation or position) then
        if known then return 'invalid_issued' end
        if has_unknown_marker() then return 'invalid_unknown' end
    end
    if op == 'validate' then return reservation and 'ok' or known and 'invalid_issued' or 'invalid' end
    if reservation then
        local item = active[reservation]
        if op == 'preflight' then
            if not item.refreshed then
                item.refreshed, item.expires = true, now + reserve_ms
            elseif item.expires - now < math.floor(reserve_ms / 2) then
                return 'invalid_issued'
            else return 'ok' end
        else
            item.id, item.token, item.expires = '', token, now + lease_ms
            mark_issued()
        end
        dirty = true
        return 'ok'
    end
    if op == 'acquire' and id ~= '' then return known and 'invalid_issued' or 'invalid' end
    -- Simulate claims of earlier eligible waiters. Saturated groups do not
    -- block unrelated waiters (including owners using the public reserve).
    for i, item in ipairs(waiting) do
        if position and i >= position then break end
        if not blocked(count, item.groups, 'active_cap') then add(count, item.groups) end
    end
    local result = blocked(count, groups, 'active_cap')
    if result then
        if op ~= 'preflight' or id == '' then return result end
        local retry = rate_retry(rate, download_limit, false)
        if retry then
            if position then table.remove(waiting, position); dirty = true end
            return 'rate_' .. retry
        end
        if position then
            local item = waiting[position]
            item.expires = math.min(now + idle_ms, item.deadline)
        else
            local full = blocked(queued, groups, 'queue_cap')
            if full then return full end
            local exhausted = rate_retry(queue_rate, queue_limit, true)
            if exhausted then return 'rate_' .. exhausted end
            mark_issued()
            table.insert(waiting, {id=id, identity=identity, groups=groups, expires=now + idle_ms, deadline=now + max_wait_ms})
        end
        dirty = true
        return 'waiting_' .. result
    end
    if op == 'preflight' and id == '' then return 'ok' end
    if id ~= '' then
        if position then
            table.remove(waiting, position)
            dirty = true
        end
        local retry = rate_retry(rate, download_limit, true)
        if retry then return 'rate_' .. retry end
        mark_issued()
    end
    local ttl = op == 'acquire' and lease_ms or reserve_ms
    table.insert(active, {id=id, token=token, identity=identity, groups=groups, expires=now + ttl, probe_binding=probe_binding})
    dirty = true
    return 'ok'
end
local result = run()
if dirty then
    local expires = now
    for _, item in ipairs(active) do expires = math.max(expires, item.expires) end
    for _, item in ipairs(waiting) do expires = math.max(expires, item.expires) end
    if expires == now then redis.call('DEL', KEYS[1])
    else redis.call('SET', KEYS[1], cjson.encode({active=active, waiting=waiting}), 'PX', expires - now) end
end
return result
"""
