# Historical incident: connection pool exhaustion

> This note records the previous synchronous HTTP database implementation. For current guidance, use [Database connection lifecycle](database-connection-lifecycle.md).

## Incident

During a load test the backend stopped serving requests after roughly 10–20 minutes and logged `sqlalchemy.exc.TimeoutError: QueuePool limit of size 20 overflow 20 reached`. The investigation focused on synchronous SQLAlchemy sessions created by FastAPI dependencies and then passed to repository calls via `run_in_threadpool` in async handlers.

The patch removed those wrappers from the then-current photo, gallery, auth, user, and public handlers and the gallery repository. Some database-only handlers became synchronous; mixed handlers kept unrelated work offloaded where needed. This was a change to the old architecture, not a general rule that FastAPI dependencies plus `run_in_threadpool` cause leaks. The incident note recorded passing tests but no completed follow-up load test.

## Current practice

HTTP requests now use an async session with function-scoped dependency cleanup; Celery workers use a separate synchronous pool. Await HTTP repository operations, and keep database sessions out of streaming generators. To diagnose exhaustion, inspect pool checkout counts and durations: a long-lived request session does not by itself mean a connection is still checked out.
