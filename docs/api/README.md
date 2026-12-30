# API Documentation

Use [Swagger UI](http://localhost:8000/docs) or the [OpenAPI schema](http://localhost:8000/openapi.json) from a running local backend for exact paths, request bodies, response schemas, and status codes. See [local setup](../../README.md#local-development) to start the API. ReDoc is disabled.

The paths below are relative to the FastAPI backend (`http://localhost:8000` by default), with no `/api` or version prefix. For browser requests through the default Vite dev proxy, `/api` is a proxy prefix stripped before forwarding. See [Vite configuration](../../frontend/vite.config.ts) for overrides and the [app entry point](../../src/viewport/main.py) for router mounts and CORS.

## Owner API

- **Authentication:** `POST /auth/register` requires an invite and returns `204`. `POST /auth/login` issues tokens, and `POST /auth/refresh` rotates the refresh token. Send `Authorization: Bearer <access_token>` to protected owner routes such as `GET /me`. See [authentication and authorization](../backend/auth.md) and [authentication abuse protection](../auth-abuse-protection.md).
- **Projects and galleries:** `POST /projects` creates an empty project, then `POST /projects/{project_id}/galleries` adds a gallery. Use `GET /projects` for the top-level list and `GET /galleries/{gallery_id}` for gallery detail and media. See [project and gallery contracts](../projects-and-galleries.md) for the compatibility routes and ordering rules.
- **Uploads:** `POST /galleries/{gallery_id}/photos/batch-presigned` issues S3 upload URLs. Upload media directly to storage, then call `POST /galleries/{gallery_id}/photos/batch-confirm` for images or `POST /galleries/{gallery_id}/photos/{photo_id}/multipart/complete` for multipart videos. Confirmation queues media processing; it does not mean the media is ready. See [upload flow and accounting](../backend/quotas.md).
- **Share links:** Manage direct links under `/galleries/{gallery_id}/share-links` and project links under `/projects/{project_id}/share-links`. Owner-wide management and analytics live under `/share-links`.

Pagination is endpoint-specific. For example, `GET /projects?page=1&size=10` returns `projects`, `total`, `page`, and `size`, while `GET /galleries` returns `galleries` instead of `projects`. Public gallery media uses `limit` and `offset`.

```bash
curl -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  'http://localhost:8000/projects?page=1&size=10'
```

## Public share API

- `GET /s/{share_id}` returns gallery media for a direct gallery link or project navigation for a project link. `GET /s/{share_id}/galleries/{gallery_id}` fetches a listed gallery through a project link. These are API routes; client share URLs begin with `/share/`.
- Missing or inactive shares return `404`; expired shares return `410`. Password-protected links use `POST /s/{share_id}/unlock` to set a share-access cookie rather than an owner bearer token. See [password-protected links](../sharelink-passwords.md).
- Public selection configuration and sessions are under `/s/{share_id}/selection`. Resume a selection with the resume token or share-scoped resume cookie. Owner configuration, session actions, and exports are in the [selection router](../../src/viewport/api/selection.py); see [share-link detail](../sharelink-detail.md) for how the owner uses them.
- Single-file downloads use `GET /s/{share_id}/photos/{photo_id}/download` and redirect to storage. ZIPs stream from `GET /s/{share_id}/download/all` or, for one listed project gallery, `GET /s/{share_id}/galleries/{gallery_id}/download/all`. See [download quality](../download-quality.md) for estimates, quality options, and owner download routes.

For implementation, start at the [routers](../../src/viewport/api/) and [Pydantic schemas](../../src/viewport/schemas/). Go to [backend documentation](../backend/README.md) for persistence and deployment guidance.
