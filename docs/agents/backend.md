# Backend changes

## HTTP and persistence

- In `src/viewport/`, follow `api/` → `repositories/` → `models/`. Reuse providers in `dependencies.py` for repositories and lifespan services. Keep DB/S3 orchestration (including gallery deletion and rename) in the repository. Celery uses synchronous `task_db_session()`; [HTTP session scope and checkout metrics](../database-connection-lifecycle.md) differ.
- Filter and sort in SQL **before** pagination. Exclude deleted galleries. Private search stays within the gallery and totals reflect the filter. Public totals cover the full visible gallery, using its persisted sort. Owner project aggregates include direct-only galleries. Use gallery terminology, not duplicate `folder_*` fields.
- Selection writes lock photo before session; enforce limits under the session lock. Keep gallery context in exports and neutralize formula-like cells at CSV serialization. Store daily share aggregates and hashed visitors, not raw opens; see [counting windows](../sharelink-detail.md).
- Admin mutations require authenticated, CSRF-checked, confirmed single-target POSTs and an `AdminEvent` in the same transaction. Use `services/account_deletion.py` for both deletion paths. See [auth and cleanup](../backend/auth.md).

## Migrations

From the root, use the uv environment. Run in order:

1. Bring the local DB to head with `uv run alembic upgrade head` **before changing models**.
2. Edit models, then `uv run alembic revision --autogenerate -m "..."`. Inspect both directions; retain only intended changes. Preserve `use_alter=True` on `Gallery.cover_photo_id` and the `photos_gallery_id_fkey` false-positive filter in `src/viewport/alembic/env.py`.
3. Apply the revision locally with `uv run alembic upgrade head`. Require `uv run alembic check` → `No new upgrade operations detected.` Run `uv run pytest tests/test_migrations.py`.

Only for local history rewrites, never shared history: `alembic stamp --purge <revision>` realigns the pointer, not the schema.

## Checks and infrastructure

- Use `uv run pytest <test paths>`; `just pretty` formats and fixes, `just mypy` type-checks. Reuse session-scoped Testcontainers and `app_client`/`client` overrides in `tests/conftest.py`. Gate DB/S3 lazily, mark actual storage tests `pytest.mark.requires_s3`, retain per-test truncation and bucket isolation.
- Docker preflight, `--require-docker`, coverage and BuildKit targets → [backend CI](../backend-ci.md). Native codecs, libvips, ExifTool, dependency stripping or base image changes → [image constraints](../backend-image-size.md); verify runtime and test targets with `ci/check_backend_media.py`.
- Metrics → [local observability](../local-observability.md). Use bounded labels without identifiers, URLs, user data or exception strings. Isolate fresh multiprocess directories per prefork worker; sync task names with `worker_metrics.py`. Metrics must tolerate full tmpfs. When upgrading prometheus-client check `worker_metric_store.py` and run `tests/test_worker_metrics.py`. Use `viewport_exporter`, not the DB owner.
