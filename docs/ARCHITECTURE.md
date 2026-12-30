# System architecture

Viewport separates the **owner workspace** from **public delivery**. A project contains galleries; a gallery holds photos and videos. A direct gallery link has its own permissions. A project link exposes only listed galleries, even when a client sends an explicit gallery ID. See [projects and galleries](projects-and-galleries.md).

```mermaid
flowchart LR
    Browser[React SPA] -->|owner or public API| API[FastAPI]
    Browser -->|presigned transfers| Store[S3-compatible storage]
    API --> DB[(PostgreSQL)]
    API --> Cache[Redis-compatible service]
    API -->|enqueue| Workers[Celery workers]
    Beat[Celery Beat] -->|scheduled jobs| Workers
    Workers --> Store
    Workers --> DB
    API -->|metadata, tags, ZIP streams| Store
```

## Identity and authorization

Registration requires an invitation code. A valid code returns 204 for new and existing accounts; login is a separate request. Access and rotating refresh tokens authenticate owners. Admin login uses the same email and password but also requires `is_admin`. Admin sessions use a separate signing key, and administrative actions are audited. [Account lifecycle](backend/auth.md) · [Abuse protection](auth-abuse-protection.md).

Public requests don't borrow the owner's bearer token. Protected links unlock via a signed, scoped cookie. See [password gates](sharelink-passwords.md) and [visit counting](sharelink-detail.md). Appearance previews use owner authorization and don't record public visits.

## Upload and delivery

1. FastAPI authorizes the gallery, reserves original bytes in PostgreSQL and issues upload intents. The browser sends image bytes or multipart video parts directly to storage.
2. Confirmation or multipart completion finalizes accounting and dispatches processing. Workers create thumbnails, posters and playback files. Retries must not charge twice. [Quota transitions](backend/quotas.md) · [Worker contracts](agents/media.md).
3. Listings and download endpoints sign current delivery objects on demand. Redis caches short-lived URLs; persistent object keys belong in PostgreSQL. [Rotation](photo-rotation.md) publishes immutable derivatives without replacing uploads. [Publication JPEGs](download-quality.md) require explicit preparation.
4. Streaming responses use resolved data rather than retaining a DB session during transfer. See [connection lifetime](database-connection-lifecycle.md).

## Runtime boundaries

[Frontend services](frontend/structure.md) isolate transport from pages; [demo mode](frontend/demo-backend.md) uses local state instead of backend auth. [Backend dependencies](backend/structure.md) separate request-scoped repositories from shared clients. The frontend image serves static assets with SPA fallback; route API traffic separately. See [development](development/README.md), [deployment](deployment/README.md) and [monitoring](local-observability.md).
