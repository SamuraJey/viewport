# Backend Documentation

Start the FastAPI backend and its local services using the [root setup guide](../../README.md#local-development). Runtime and dependency versions live in [pyproject.toml](../../pyproject.toml).

## Application boundaries

- [App entry point](../../src/viewport/main.py): mounts routers, initializes shared S3 and Redis services in lifespan, and configures CORS, metrics, and SQLAdmin.
- [API routers](../../src/viewport/api/) and [Pydantic schemas](../../src/viewport/schemas/): define the HTTP contract. Shared providers in [dependencies.py](../../src/viewport/dependencies.py) inject repositories and services.
- [Repositories](../../src/viewport/repositories/) and [models](../../src/viewport/models/): own PostgreSQL queries, transaction boundaries, and SQLAlchemy mappings.
- [Celery configuration](../../src/viewport/celery_app.py): dispatches background work such as media processing and cleanup. Media bytes live in S3-compatible storage; PostgreSQL holds metadata and accounting.

## Database access

HTTP handlers await repository methods that use SQLAlchemy `AsyncSession`. Use `Depends(get_db, scope="function")` for HTTP consumers of `get_db` so the dependency closes the session before response streaming. Finish database work before returning a streaming response and pass only plain values to the generator. Celery workers use a separate synchronous pool via `task_db_session()`.

Use thread-pool offloading for blocking operations such as bcrypt or Celery publication, not for work on the request's database session. For transaction lifetime, checkout metrics, and lifecycle tests, see [database connection lifecycle](../database-connection-lifecycle.md).

## Task guides

| If you are changing… | Read |
| --- | --- |
| Routes, request/response contracts | [API documentation](../api/README.md) |
| ORM models, constraints, or relationships | [Database models](models.md) |
| Owner or public gallery visibility, ordering, or proofing scope | [Projects and galleries](../projects-and-galleries.md) |
| Login, registration, refresh, or private admin access | [Authentication and authorization](auth.md) · [Abuse protection](../auth-abuse-protection.md) |
| Upload state or storage accounting | [Storage quotas](quotas.md) |
| Tests, media dependencies, or CI images | [Backend CI](../backend-ci.md) |
| Local metrics or release images | [Local observability](../local-observability.md) · [Release builds](../deployment/release-builds.md) |
