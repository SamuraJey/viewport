# Local metrics: Grafana and Deckhouse Prom++

Use the Linux development stack, not the deployment compose files. Start with the usual local `.env`, `.env.prod`, database migrations and storage bucket. Use the same Compose project as the local database.

Copy the templates once, keeping any existing local settings:

```sh
cp -n docker-compose.observability.yml.example docker-compose.observability.yml
cp -n observability/prompp.yml.example observability/prompp.yml
```

For a new installation, set `VIEWPORT_EXPORTER_DSN` in the ignored root `.env` to `postgresql://<user>:<password>@postgres:5432/<database>?sslmode=disable` using the development database settings in `docker-compose.yml`. The exporter connects to `postgres`, not `localhost`. Keep private targets and credentials in the ignored files, not in templates, dashboards or provisioning files. The monitoring services store runtime data in Docker named volumes.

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
- Counts use changes between observed samples, including the first sample of a new route when the API was already monitored. Restarts and scrape gaps can make totals approximate. A dash for latency means no measurable requests. Background activity panels use rounded counter increases; a task's first event may precede its first scrape. Inspect `viewport_celery_tasks_total` for cumulative task attempts.

Use the time picker for the visible period (5 minutes to 7 days) and Refresh for automatic updates. **Столбцы** sets the minimum bucket width; Grafana can widen it for long periods. **Усреднение** controls the sliding window for throughput and latency charts. **Перцентиль** selects the latency percentile for the overview and diagnostics. At p95, roughly 95% of observations fall at or below the displayed duration. Histogram values are estimates, especially for small samples.

Expand **API** for total and per-route RPS. The total uses the API latency histogram's request count, which exists before the first request. Expand **Celery** for successful tasks per second. Photo tasks include thumbnail batches, rotation and publication; video tasks include video batches. A batch counts once, not once per file. Retry attempts, failures and housekeeping are excluded from these two lines.

The API reports request classes, latency, in-flight requests, DB pool usage, auth decisions, S3 and Redis operations and presign lookup outcomes. S3 timing includes local signing; direct browser transfers do not pass through the API. Postgres and Valkey exporters use local Compose settings. Queue lengths cover only `celery` and `video` in broker DB 0, not running tasks. Celery counts completed attempts including retries, not unique uploads. Each worker uses its own empty tmpfs for prefork metrics (main `9808`, video `9809`). Normal child recycling retains counters and removes live gauges. A hard kill can leave stale gauges until worker restart. Worker restart resets its local samples.

Keep labels bounded at instrumentation time: route templates, grouped status, fixed HTTP methods, known operations, task names and outcomes. Do not use IDs, filenames, object keys, query strings, client addresses, raw exceptions or arbitrary broker keys. Review new series with `scrape_series_added` and `scrape_samples_post_metric_relabeling`. Prom++ rejects a scrape above 5,000 samples after filtering, 20 labels per sample or 256 bytes per label value. Local retention is seven days or 2 GB of TSDB blocks, whichever is reached first; allow extra space for WAL and active data.

To stop monitoring without removing site data, stop only the monitoring services and restore the base worker definitions:

```sh
docker compose -f docker-compose.yml -f docker-compose.observability.yml stop grafana prompp blackbox valkey-exporter postgres-exporter
docker compose -f docker-compose.yml up -d --no-deps celery_worker celery_video_worker
```
