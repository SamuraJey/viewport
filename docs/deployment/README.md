# Deployment guide

## Choose the right configuration

- **Local development:** [`docker-compose.yml`](../../docker-compose.yml) starts PostgreSQL, Valkey, RustFS and two Celery workers. The API and Vite run on the host; the web app is at `http://localhost:5173` after [local setup](../development/README.md#choose-a-local-setup). The Compose credentials and published dependency ports are for development only.
- **Production:** Deploy the [release images](release-builds.md) with your own service, network and proxy configuration. There is no checked-in production Compose stack. `docker-compose-true-nas-deploy.yml` is an [ignored](../../.gitignore) local configuration, not a template to distribute or deploy as-is. `nginx.conf.example` is an S3 forwarding snippet, not a complete reverse proxy configuration.

## Build and route the release

Push a new version tag to trigger the [Woodpecker release build](../../.woodpecker/release.yaml). Wait for both `viewport/backend` and `viewport/frontend` to publish successfully; a partial release can leave only the backend image. Deploy matching immutable image tags or digests from the same release. GitHub Actions [CI](../../.github/workflows/ci.yml) checks builds and tests separately; it does not deploy them.

| Component | Runtime and routing |
| --- | --- |
| Frontend | [`Dockerfile.frontend`](../../Dockerfile.frontend) builds Vite assets and serves them from Nginx on port `80` with SPA fallback. Nginx in this image does not proxy API or S3 traffic. |
| API | [`Dockerfile.backend`](../../Dockerfile.backend) runs Uvicorn on port `8000`. Route HTTPS traffic through the deployment proxy. Keep `/admin/`, `/docs`, `/openapi.json` and `/metrics` off the public proxy. |
| Workers | Run the same backend image for the main Celery worker with Beat and for the worker consuming the `video` queue. Use the commands in [development Compose](../../docker-compose.yml) as a reference, without copying its credentials, ports or bind mounts. Run only one Beat scheduler. |
| Data services | Provision PostgreSQL, Valkey (Redis-compatible) and a private S3-compatible bucket. Restrict network access to the database, Valkey and object-store administration. Persist PostgreSQL and object storage independently of the application containers and back them up. |

Set `VITE_API_URL` **at build time** to the browser-facing absolute HTTPS API base. The [release workflow](../../.woodpecker/release.yaml) supplies it from `vite_api_url`; changing an environment variable on the running Nginx container cannot change the built bundle. If you use a base like `https://app.example.com/api`, configure the proxy to strip `/api` before forwarding to FastAPI. Keep SPA routes such as `/share/...` separate from public API routes under `/s/...`. If the frontend uses a separate origin, allow that origin explicitly in the [API CORS configuration](../../src/viewport/main.py); this allowlist is not an environment variable.

The gallery selection `links.csv` export builds `/share/{id}` links from the public base URL of the API request. Prefer a same-origin API. If the API has its own host, route `/share/` on that host to the frontend or redirect it to the frontend origin, preserving the path and query. Verify by opening a link from the exported CSV.

The [same-origin S3 proposal](../plans/PLAN_SAME_ORIGIN_S3_UPLOADS.md) is a plan, not a description of the deployed settings. In particular, the backend currently uses [one `S3_ENDPOINT`](../../src/viewport/s3_utils.py) for S3 calls and presigning. Use an HTTPS endpoint reachable by both the API and browsers, with the correct bucket and deployment-specific credentials. Preserve the signed host (including any nonstandard port), path and query when proxying. Keep the bucket private; verify the browser can read `ETag` from cross-origin multipart PUT responses and check startup logs for bucket CORS errors. See [S3 credentials and recovery](../s3-credentials.md).

## Configure, migrate and verify

1. **Configure private settings.** Inject deployment-specific `POSTGRES_*`, `CELERY_BROKER_URL`, `CELERY_RESULT_BACKEND`, `REDIS_URL` and `S3_*` as needed for the API and workers. Give the API distinct, strong `JWT_SECRET_KEY` and `ADMIN_JWT_SECRET_KEY` values; keep `INVITE_CODE` unset when registration should be disabled. Keep secrets out of release images, Vite settings and version control. See [authentication configuration](../backend/auth.md).
2. **Configure proxy trust.** Keep the backend listener private. When using a reverse proxy, set `AUTH_RATE_LIMIT_TRUSTED_PROXY_CIDRS` to its exact peer addresses or narrow subnets and sanitize inbound forwarding headers. Leave Uvicorn's `--no-proxy-headers` enabled so the app can verify the raw peer itself. See [trusted proxy policy](../auth-abuse-protection.md#trusted-proxy-policy).
3. **Apply the schema once, before starting the new API and workers.** Back up PostgreSQL and coordinate draining traffic and workers if the migration is incompatible with the running version. From a private checkout of the same release, set `sqlalchemy.url` in its local [`alembic.ini`](../../alembic.ini) to the intended database; it is independent of `POSTGRES_*`. Confirm the target, then run `uv run alembic current`, `uv run alembic upgrade head` and `uv run alembic current` to confirm the revision reached head. The backend runtime image does not copy `alembic.ini` or run migrations on startup.
4. **Validate through the deployed routes.** Check backend and worker logs, then exercise sign-in, a public share link (including password and selection cookies if enabled), upload, photo and video processing, and download. The backend image healthcheck only requests `/`; it does not certify that dependencies or browser transfers work. Keep the previous image references and a database recovery plan; rolling back images alone does not roll back the schema.

For monitoring signals and metric semantics, see the [local observability guide](../local-observability.md). Its example stack is for development, not internet-facing deployment.
