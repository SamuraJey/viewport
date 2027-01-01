# Local metrics: Grafana and Deckhouse Prom++

Use the Linux development stack, not the deployment compose files. Start with the usual local `.env`, `.env.prod`, database migrations and storage bucket. Use the same Compose project as the local database.

Copy the templates once, keeping any existing local settings:

```sh
cp -n docker-compose.observability.yml.example docker-compose.observability.yml
cp -n observability/prompp.yml.example observability/prompp.yml
```

Start the base database with `docker compose up -d postgres`. Once per development database, open `docker compose exec postgres psql -U viewport -d viewport` and create a dedicated monitoring login:

```sql
CREATE ROLE viewport_exporter LOGIN;
GRANT CONNECT ON DATABASE viewport TO viewport_exporter;
GRANT pg_monitor TO viewport_exporter;
ALTER ROLE viewport_exporter SET default_transaction_read_only = on;
\password viewport_exporter
```

Enter a unique password at the prompt. Set `VIEWPORT_EXPORTER_PASSWORD` to the same value in the ignored root `.env`. Do not grant the exporter ownership, application table access or superuser privileges. Keep private targets and credentials in the ignored files. The monitoring services store runtime data in Docker named volumes.

Upgrading an existing overlay: apply the new `postgres-exporter` environment and Prom++ metric filters from the templates to your local copies, remove `VIEWPORT_EXPORTER_DSN`, and recreate the exporter. If the old account's password was exposed, rotate it and update all clients using it; changing the exporter login does not revoke that password.

Run these commands in separate terminals, skipping applications already running on those ports:

```sh
docker compose -f docker-compose.yml -f docker-compose.observability.yml up -d
uv run uvicorn viewport.main:app --reload --loop asyncio --reload-dir src
cd frontend && npm run dev
```

The overlay recreates both workers. Wait for current jobs to finish first. The API and Vite run on the host; Prom++, Grafana and the HTTP probe use Linux host networking to reach loopback. New listeners bind only to `127.0.0.1`. Do not publish them through a reverse proxy. Grafana allows anonymous Viewer access, without a default admin account. Existing site ports and the API's `/metrics` route are unchanged.

- [Grafana overview](http://127.0.0.1:3000/): provisioned from `observability/dashboards/overview.json`. The PromPP datasource uses the Prometheus-compatible API of [Deckhouse Prom++](https://github.com/deckhouse/prompp), not a separate Prometheus server.
- [Scrape targets](http://127.0.0.1:9090/targets): eight targets, every 10 seconds. Check `probe_success`, `pg_up` and `redis_up` as well as `up`: an exporter can answer while its dependency is down. The frontend probe checks HTML availability, not JS execution or browser performance. RustFS uses `/health/live`.
- [API metrics](http://127.0.0.1:8000/metrics): use the site outside demo mode to generate backend traffic. The scrape itself does not count. The overview defaults to 12 hours. It shows request counts for the selected period, not requests per second. Bars show completed intervals of at least five minutes; the current interval can contribute to the summary before it appears on the chart. Expand a section below for diagnostics.
- Counts use the last sample at or before each interval as the baseline for the same counter lifetime. A restart between that sample and the first scrape can invalidate the baseline even if the counter grew. Resets within an interval and missing baselines use estimates; the first event of a new task series can precede its first scrape. Inspect `viewport_celery_tasks_total` for cumulative attempts. A dash for latency means no measurable requests. An unavailable broker leaves a gap in queue depth rather than reporting zero.

Use the time picker for the visible period (5 minutes to 7 days) and Refresh for automatic updates. **Столбцы** sets the minimum bucket width; Grafana can widen it for long periods. **Усреднение** controls the sliding window for throughput and latency charts. **Перцентиль** selects the latency percentile for the overview and diagnostics. At p95, roughly 95% of observations fall at or below the displayed duration. Histogram values are estimates, especially for small samples.

Expand **API** for total and per-route RPS. The total uses the API latency histogram's request count, which exists before the first request. Expand **Celery** for successful tasks per second. Photo tasks include thumbnail batches, rotation and publication; video tasks include video batches. A batch counts once, not once per file. Retry attempts, failures and housekeeping are excluded from these two lines.

The API reports request classes, latency, in-flight requests, DB pool usage, auth decisions, S3 and Redis operations and presign lookup outcomes. S3 timing includes local signing; direct browser transfers do not pass through the API. Postgres and Valkey exporters use local Compose settings. Queue lengths cover only `celery` and `video` in broker DB 0, not running tasks. Celery counts completed attempts including retries, not unique uploads. Each worker uses its own empty tmpfs for prefork metrics (main `9808`, video `9809`). Normal child recycling retains counters and removes live gauges. A hard kill can leave stale gauges until worker restart. Worker restart resets its local samples.

### ZIP downloads

- `viewport_zip_attempts_total{scope}` and `viewport_zip_outcomes_total{scope,outcome}` count admission attempts and their terminal results. `viewport_zip_active{scope}` counts local slots held during preparation and transfer; `viewport_zip_streaming{scope}` counts responses sending archives after the headers are sent. `viewport_zip_gate_total{scope,stage,outcome}` distinguishes ZIP rate limits (including ticket attempts), queue decisions, and confirmed-outage local preflight. `409` may mean an invalid, expired or used reservation (`invalid_wait`), missing publication files, or a pending private photo rotation. `429` denotes requester/rate limits, and `503` denotes shared or process capacity (or shared admission unavailable). Only `X-Zip-Queue: waiting` asks the browser to poll; it and `Retry-After` are exposed by CORS.
- `viewport_zip_bytes_total{scope}` counts bytes handed to the ASGI server, not bytes verified on the client. `viewport_zip_files_total{scope}` counts entries generated, including entries in archives interrupted before completion. These counters are posted when each response ends.
- `viewport_zip_prepare_seconds{scope}` measures admitted preparation, including download analytics; watch `prepare_error`, `prepare_timeout` (30-second deadline, `504`), and `cancelled` (request cancellation). `viewport_zip_s3_latency_seconds{operation}` measures object opens and reads. `viewport_zip_duration_seconds{scope,outcome}` measures time holding a local slot. Watch `send_timeout`, `no_progress`, and `lease_lost` separately from `disconnect`, storage `error`, and `completed`. An ASGI send has a 30-second deadline and 120 seconds without a non-empty body send stops the transfer. Neither is a total duration cap for a progressing download.

ZIP metrics are local to each API process. Discover them on `/metrics`; the API scrape drops `_created` samples, not ZIP counters or histograms. `scope` is only `owner` or `share`; the labels never contain the owner or share ID.

ZIP S3 requests use a dedicated async connection pool. A browser disconnect cancels pending storage I/O; the response body closes after the read unwinds, returning the connection slot. GET has a 20-second deadline; assembling each body chunk has a 10-second wall-clock deadline even if S3 keeps trickling bytes. A read timeout can resume only at the last delivered byte and only against the verified object version.

The process hard caps still apply during a Valkey outage. A confirmed outage may offer a local advisory download without a reservation; an ambiguous or stale reservation is not redeemed locally. During recovery, work accepted locally may briefly overlap work tracked globally, but fallback-only leases converge back to shared limits within a bounded lease period. Behind a reverse proxy, configure `AUTH_RATE_LIMIT_TRUSTED_PROXY_CIDRS` for only the trusted proxy chain and pass the real client through `Forwarded` or `X-Forwarded-For` consistently. Without this, different visitors can all hit the same IP or IP-and-share limit. Do not trust arbitrary client-supplied forwarding headers. The cookie-free visitor identity is separate from the IP bucket; both are bounded keyed hashes, not metric labels.

Keep labels bounded at instrumentation time: route templates, grouped status, fixed HTTP methods, known operations, task names and outcomes. Do not use IDs, filenames, object keys, query strings, client addresses, raw exceptions or arbitrary broker keys. Review new series with `scrape_series_added` and `scrape_samples_post_metric_relabeling`. Prom++ rejects a scrape above 5,000 samples after filtering, 20 labels per sample or 256 bytes per label value. Local retention is seven days or 2 GB of TSDB blocks, whichever is reached first; allow extra space for WAL and active data.

If a worker's metrics tmpfs fills up, the affected writer logs a warning and stops updating its shard. Jobs and database connections continue, but counts and gauges can be incomplete even when `/metrics` is reachable. Recreate the affected worker when idle to reclaim storage and resume collection.

## Updating Grafana 13

The overlay defaults to `grafana/grafana:13.4`. To pull the latest patch and recreate only Grafana, run:

```sh
docker compose -f docker-compose.yml -f docker-compose.observability.yml up -d --no-deps --pull always grafana
```

For a newer 13.x minor, set `GRAFANA_13_MINOR` in `.env` to the number after `13.` (for example, `5` for 13.5 once available) and run the same command. Existing local overlays must first copy the `image:` line from the template. The major version stays at 13.

Before migrating from Grafana 12, stop Grafana and back up its `grafana_data` volume. [Grafana 13 migrates dashboard storage](https://grafana.com/docs/grafana/latest/upgrade-guide/upgrade-v13.0/); restore the backup before rolling back to 12.

## Stopping monitoring

To stop monitoring without removing site data, stop only the monitoring services and restore the base worker definitions:

```sh
docker compose -f docker-compose.yml -f docker-compose.observability.yml stop grafana prompp blackbox valkey-exporter postgres-exporter
docker compose -f docker-compose.yml up -d --no-deps celery_worker celery_video_worker
```
