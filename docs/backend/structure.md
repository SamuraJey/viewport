# Backend project structure

Paths below are relative to `src/viewport/`. For request and response shapes use [the API guide](../api/README.md) and the running OpenAPI schema.

## Adding a route

1. Choose the scope in `api/`: owner identity from `auth_utils.py`, public access via `sharelink_access.py`, or private operations under `admin/`. Keep [share visibility](../projects-and-galleries.md) in the authorization path, not just in UI filtering.
2. Define wire models in `schemas/`. Inject the repository through `dependencies.py`; e.g. `repository: GalleryRepository = Depends(get_gallery_repository)`. Reuse the same providers for nested dependencies. `main.py` initializes shared S3, Redis and presign services during lifespan.
3. Keep ownership, filtering, ordering and transaction boundaries in `repositories/` against `models/`. Use asynchronous SQLAlchemy for HTTP. A provider consuming `models/db.py` directly takes `db: AsyncSession = Depends(get_db, scope="function")`. Resolve all data before streaming. [Session lifecycle](../database-connection-lifecycle.md).
4. Verify the route and affected consumers. For schema changes follow [migration order](../agents/backend.md#migrations) before editing models. See [test isolation and CI](../backend-ci.md).

## Following an upload

Start at batch presigning, not a file-body POST. The browser transfers originals to storage. After confirmation the worker, not the request, produces thumbnails. Trace [quota transitions](quotas.md) and [media invariants](../agents/media.md) for failure and retry behavior.

- `celery_app.py` configures scheduling. Background tasks use synchronous `task_db_session()` separately from request sessions. `background_tasks.py` handles processing and cleanup; `thumbnail_tasks.py` bounds photo payloads.
- `rotation_tasks.py` and `publication_tasks.py` publish distinct derivatives. `photo_rotation.py` resolves full-size delivery. `downloads.py`, `zip_utils.py` and `zip_stream.py` handle download selection, filenames and streaming.
- `services/presigned_cache.py` owns URL expiry and invalidation over `services/redis_service.py`. See [credential rotation](../s3-credentials.md) before changing signing identity.
