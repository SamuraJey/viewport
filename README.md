<h1 align="center">
  <img src="docs/viewport-cover.webp" alt="Viewport" width="100%">
</h1>

<p align="center">
  <strong>Self-hosted client galleries for photographers.</strong><br>
  Share a shoot, collect favorites and deliver photos and videos through one link.<br>
  Clients don’t need an account.
</p>

<p align="center">
  <a href="#try-the-demo">Try the demo</a> ·
  <a href="#from-shoot-to-delivery">How it works</a> ·
  <a href="#local-development">Local setup</a> ·
  <a href="#field-guide">Documentation</a>
</p>

## Try the demo

All you need is **Node.js 24** and npm. The demo runs in your browser without an API server, database or storage account.

```bash
git clone https://github.com/SamuraJey/viewport.git
cd viewport/frontend
npm ci
npm run dev
```

Open [localhost:5173](http://localhost:5173) and choose **Open demo dashboard**. Open a sample project, then select **Edit presentation** to see how the same cover looks on a phone and a desktop.

Demo changes stay in this browser. To send a link to someone on another device, [run the full stack](#local-development).

## From shoot to delivery

Imagine a wedding with three galleries: **Ceremony**, **Reception** and **Portraits**. Send guests one project link for the first two. Keep Portraits out of the project link and share it directly with the couple.

1. **Organize the shoot.** Create a project, add galleries and drag them into viewing order. Drop in photos, videos or a folder of files. Folder uploads include only the top level.
2. **Design the gallery.** In Appearance Studio, pick a cover, adjust its focal point and choose the typography, theme and grid. Compare the draft with the saved design before publishing.
3. **Share and collect favorites.** Set a password or expiry date for each link. Clients can select photos across the galleries on a project link and leave comments. Set a selection limit and export the results as CSV.
4. **Deliver the files.** Clients can download individual files or a ZIP. Offer full-resolution photos or prepare smaller JPEGs for publication, up to 2048 px on the long edge. Videos download in their original format.

After delivery, check views and downloads for each link. You can disable one link without taking the other galleries offline.

## Local development

Use this setup for real accounts, uploads and background processing. Start from the repository root with **Python 3.14**, **uv**, **just**, **Node.js 24**, **Docker Compose** and **libvips** installed.

> [!IMPORTANT]
> [Compose](docker-compose.yml) runs PostgreSQL, Valkey, RustFS and two Celery workers. It does **not** start the API or web app. The bundled credentials and exposed ports are for local development only.

### 1. Configure the API and workers

Run `just init`. Create two untracked files at the repository root. If they already exist, merge the settings instead of replacing them.

**`.env`** — the API runs on the host. Replace the three values in angle brackets. Use two distinct random signing keys of at least 32 characters each. Without `INVITE_CODE`, registration is disabled.

```dotenv
POSTGRES_HOST=localhost
POSTGRES_DB=viewport
POSTGRES_USER=viewport
POSTGRES_PASSWORD=viewport
JWT_SECRET_KEY=<random-user-signing-key>
ADMIN_JWT_SECRET_KEY=<different-random-admin-signing-key>
INVITE_CODE=<local-registration-code>
```

**`.env.prod`** — despite the filename, the local workers read this file. Copy the settings from `.env`, replace `POSTGRES_HOST` and add the two Celery URLs:

```dotenv
POSTGRES_HOST=postgres
CELERY_BROKER_URL=redis://redis:6379/0
CELERY_RESULT_BACKEND=redis://redis:6379/0
```

### 2. Start storage and migrate the database

```bash
docker compose up -d postgres redis s3-service
```

Open the [RustFS console](http://localhost:9001) and sign in with the local credentials in [docker-compose.yml](docker-compose.yml) under `s3-service`. Create the `viewport` bucket. Once PostgreSQL is ready, run:

```bash
uv run alembic upgrade head
docker compose up -d celery_worker celery_video_worker
```

If you changed the database address, check `sqlalchemy.url` in [alembic.ini](alembic.ini) before migrating.

### 3. Start the API and web app

Run these in separate terminals from the repository root:

| Process | Command | Open |
| --- | --- | --- |
| API | `uv run uvicorn viewport.main:app --reload` | [Interactive API docs](http://localhost:8000/docs) |
| Web app | `cd frontend && npm ci && npm run dev` | [Viewport](http://localhost:5173) |

Register with your invite code, then sign in. If you tried the demo first, signing in with real credentials exits demo mode.

### Development checks

| Area | Working directory | Commands |
| --- | --- | --- |
| [FastAPI backend](src/viewport/) | Repository root | `just lint` · `just test` |
| [React frontend](frontend/src/) | `frontend/` | `npm run check:imports` · `npm run lint` · `npm run test:run` |

Keep Docker running for integration tests. To fail rather than skip when Docker is unavailable, run `uv run pytest --require-docker`.

## Field guide

| I want to… | Read |
| --- | --- |
| Control what clients see | [Projects and galleries](docs/projects-and-galleries.md) · [Appearance Studio](docs/frontend/gallery-appearance.md) |
| Review client feedback | [Selections and analytics](docs/sharelink-detail.md) · [Password-protected links](docs/sharelink-passwords.md) |
| Understand media processing | [Uploads](docs/photo-upload-ux.md) · [Rotation](docs/photo-rotation.md) · [Download quality](docs/download-quality.md) |
| Configure a deployment | [Release builds](docs/deployment/release-builds.md) · [S3 credentials](docs/s3-credentials.md) · [Authentication](docs/backend/auth.md) · [Rate limits](docs/auth-abuse-protection.md) |
| Work on the code | [Frontend structure](docs/frontend/structure.md) · [Demo data](docs/frontend/demo-backend.md) · [Frontend tests](docs/frontend-testing.md) · [Backend CI](docs/backend-ci.md) |
| Monitor local development | [Grafana and Deckhouse Prom++](docs/local-observability.md) |

---

<sub>Cover adapted from <a href="frontend/public/demo/mountain-credit.txt">Mountain by Andy Betts</a> for KDE Plasma. Cropped, tinted and overlaid with the Viewport wordmark. Cover licensed under <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA 4.0</a>.</sub>
