# Development guide

## Choose a local setup

- **Browser demo:** Use Node.js 24, then run `npm ci` and `npm run dev` from `frontend/`. Open [localhost:5173](http://localhost:5173) and choose **Open demo dashboard**. No backend services are needed; changes stay in that browser. See [demo data and behavior](../frontend/demo-backend.md).
- **Full stack:** Follow [Local development](../../README.md#local-development) for the API and worker environment files, RustFS bucket creation, database migration and startup order. Use Python 3.14, uv, just, Node.js 24, Docker Compose and libvips. If you use nvm, run `nvm install && nvm use` from the repository root to select [`.nvmrc`](../../.nvmrc). For backend tests that exercise native media tools on the host, install FFmpeg/FFprobe and ExifTool as well as libvips with AVIF support, or use the [backend test image](../backend-ci.md#reproduce-locally-linux).

[Development Compose](../../docker-compose.yml) runs PostgreSQL, Valkey (`redis`), RustFS (`s3-service`) and two Celery workers. It does not run the API or Vite. Run `uv run uvicorn viewport.main:app --reload` from the repository root and `npm run dev` from `frontend/` in separate terminals after setup. Open [Viewport](http://localhost:5173), [API docs](http://localhost:8000/docs) or the [RustFS console](http://localhost:9001). The default Vite `/api` proxy targets `http://localhost:8000` and strips `/api`; set `VITE_DEV_SERVER_TARGET` if the backend listens elsewhere.

## Test and lint

Start with the test file or check that covers your change. Run backend commands from the repository root and frontend commands from `frontend/`.

| Task | Command |
| --- | --- |
| Focused backend unit test | `uv run pytest tests/test_zip_stream.py` |
| Migration tests (Docker required) | `uv run pytest --require-docker tests/test_migrations.py` |
| Backend lint and types | `just lint` (Ruff and mypy); `just pretty` applies Ruff fixes and formatting |
| Full backend tests and coverage | `just test` or `just test-cov`; see the [Justfile](../../Justfile) for local recipe settings |
| Focused frontend test | `npm run test:run -- src/__tests__/services/galleryService.test.ts` |
| Frontend checks | `npm run check:imports`, `npm run check:localization`, `npm run lint`, `npm run lint:css` |
| Frontend production build check | `VITE_API_URL=https://backend.example.test npm run build` |

Testcontainers start their own PostgreSQL, RustFS and Valkey instances as needed; the local Compose stack is not required. Unless `--require-docker` is set, pytest skips Docker-dependent tests when Docker is unavailable. Treat that run as incomplete and rerun the skipped tests with Docker before claiming validation. See [backend CI](../backend-ci.md) for parity and [frontend testing](../frontend-testing.md) for Vitest projects and diagnostics. `npm test` is interactive; use `npm run test:run` for a one-shot run.

## Troubleshoot local setup

- **Login returns `502` from Vite:** A browser request to `/api/auth/login` on the frontend port is expected, including when opening Vite from another device on the LAN. Vite strips `/api` and sends `/auth/login` to the local API. Compose does not start that API: check `http://localhost:8000/docs` on the machine running Vite and start Uvicorn if it is down. Keep `VITE_API_URL` unset in development; if the API runs at a different address, set `VITE_DEV_SERVER_TARGET` and restart Vite. The API can stay on loopback when it and Vite run on the same machine.
- **Database migrations target the wrong host:** Alembic reads `sqlalchemy.url` from [`alembic.ini`](../../alembic.ini), not the API's `POSTGRES_*` settings. Check that the two point to the same development database before running `uv run alembic upgrade head`.
- **Uploads work but processing stalls:** Check `docker compose logs celery_worker celery_video_worker`. Both workers read the local `.env.prod`; container addresses differ from the host API's `.env`. Confirm the `viewport` bucket exists and look at [S3 credential diagnostics](../s3-credentials.md) for signed URL failures.
- **Need request, queue or storage metrics:** Use the [local Grafana and Prom++ overlay](../local-observability.md). Keep its listeners private; do not use it as a production configuration.

See the [deployment guide](../deployment/README.md) for release images, production configuration and rollout checks.
