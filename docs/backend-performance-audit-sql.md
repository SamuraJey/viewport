# Backend performance audit: owner project list

The owner dashboard requests `GET /projects?sort_by=manual_order&order=asc&page=1&size=10`. Selecting the projects was already fast. Most time went to scanning and ranking photos for previews, including a query that returned no previews at all. The fix uses existing PostgreSQL indexes; no migration is needed.

## Measurements

This measured the **real FastAPI handler called in-process**, not full HTTP. Both repositories, SQLAlchemy, Psycopg and PostgreSQL were real; auth was replaced by a synthetic owner identity, S3 signing by deterministic fixture URLs, and Redis was absent. Timing includes session lifecycle, queries, response assembly and Pydantic model construction, not HTTP transport, auth, Redis, S3, or the comparison dump. This was a sequential warm-cache fixture, not a cold-cache, high-concurrency or production benchmark.

PostgreSQL 17.10 ran in a disposable Docker container at Alembic revision `a1048a605d33`, on one core with the client on another physical core. The fixture contains 13 owners, 360 projects, 1,376 galleries, 460,200 photos and 182 share links. The large owner's 72 projects (70 not deleted) have variable gallery sizes, tied timestamps/positions, direct-only/deleted/empty galleries, several upload statuses, empty thumbnail keys and explicit covers.

Each final sample contains two excluded warmups and 31 interleaved pairs on the same database per page, with seeded order randomization within each pair. Complete response model dumps matched field-for-field. `p95` is a sample quantile, not a production SLO estimate.

| In-process route | Median before → after | Sample p95 before → after | SQL statements |
| --- | ---: | ---: | ---: |
| Dashboard page 1 | 543.479 → 122.813 ms (−77.4%) | 581.069 → 128.437 ms | 10 → 9 |
| Dashboard page 2 | 490.247 → 117.013 ms (−76.1%) | 506.291 → 125.127 ms | 10 → 9 |

### Plans and changes

The candidate causes were project ordering, full-photo ranking, unnecessary ranking with a zero limit, and project activity scanning every photo in each page's galleries. Project selection took 0.433 ms in the preliminary plan using the owner/manual-order index; the two window queries dominated the request. The cursor medians below include the SQL round trip and driver. The separate `EXPLAIN (ANALYZE, BUFFERS)` snapshots are not percentiles. The shown scans read zero shared blocks from disk in these captures.

| Page 1 query | Cursor median before → after | PostgreSQL execution before → after | Plan evidence |
| --- | ---: | ---: | --- |
| Project previews | 325.318 → 6.342 ms | 392.088 → 1.678 ms | Old parallel sequential scan (147,197 passed photo rows/loop × 3), hash join and sort of 31,198 page candidates before ranking. New `JOIN LATERAL` over 40 galleries, each with a backward `(gallery_id, uploaded_at)` index scan (3 rows/loop on average), incremental sort for ties and `LIMIT 1`; 39 candidates reach the project rank. Shared hits: 12,507 → 177. |
| Latest photo activity | 17.487 → 5.124 ms | 21.828 → 1.054 ms | Old index-only scan joined 32,565 rows. New index-only backward scan finds the latest timestamp per gallery in up to one row across 40 lookups, then aggregates by project. Shared hits: 284 → 134. |
| Unrequested gallery previews (`recent_limit=0`) | 82.926 ms → not executed | 96.369 ms → not executed | The old query returned zero rows but sorted 31,198 candidates, touched 1,031 shared blocks and wrote 388 temp blocks. |
| Gallery counts and original-byte sums | 31.000 → 31.098 ms | unchanged query | The old plan aggregated 32,565 rows from the galleries on the page; exact totals still require that work. |

The preview query keeps the same successful/non-null thumbnail eligibility and photo ordering (upload time then ID descending); it still ranks galleries by position then ID. An empty key uses a gallery's rank slot before it is dropped, an empty gallery contributes no preview, and deleted and public-only visibility behavior is unchanged. Activity still includes all upload statuses and live galleries, independent of thumbnail eligibility. The non-null upload timestamp means the per-gallery maximum is the first timestamp in descending order. See [project repository](../src/viewport/repositories/project_repository.py) and [gallery repository](../src/viewport/repositories/gallery_repository.py).

### Aggregate-sort follow-up

An exploratory nine-pair run compared complete responses for photo-count sort/page 2 (793.390 → 350.786 ms median), size sort/page 1 (661.230 → 339.318 ms), literal `100%` search with size sort (387.484 → 336.585 ms), page 2 of the four-result count-sort search (234.498 → 234.972 ms) and no-match search (22.438 → 22.546 ms). The aggregate sorting SQL did **not** change: faster post-pagination enrichment accounts for the improvement when the requested page has rows.

The baseline aggregate sort scanned all 460,200 photo rows and aggregated 215,021 joined rows, even when the search matched four of the owner's projects. The selective size sort took 325.062 ms in one plan capture with 12,353 shared hits. A reduced-projection SQL probe constrained galleries to those project IDs before aggregation (12.214 ms; 344 shared hits; 16 per-gallery bitmap photo probes). A reduced-projection correlated aggregate for broad count/size took 154.583/143.365 ms respectively, with 7,163 shared hits. Those SQL-only probes are not comparable to paired handler measurements and did not ship; the gain depends on selectivity and data distribution, and the default dashboard doesn't sort by aggregates. New indexes/counters were also unnecessary for the measured dashboard fix.

## Reproduce

Run from the repository root with the locked backend environment installed. Use a fresh isolated database. The example explicitly overrides Alembic's connection URL and uses a cached image (`postgres:17-alpine`, measured digest `sha256:742f40ea20b9ff2ff31db5458d127452988a2164df9e17441e191f3b72252193`). For comparable affinity, use Docker `--cpuset-cpus` and prefix the client command with `taskset -c`, selecting different physical cores. Absolute times will vary.

```bash
set -eu
work=$(mktemp -d)
container=$(docker run --rm --detach --pull=never --shm-size 256m \
  --publish 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data:rw,size=2g \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=viewport_bench \
  postgres:17-alpine postgres -c shared_buffers=256MB)
trap 'docker stop "$container" >/dev/null; rm -r "$work"' EXIT
export PGUSER=postgres PGDATABASE=viewport_bench PGHOST=127.0.0.1
export PGPORT=$(docker port "$container" 5432/tcp | sed 's/.*://')
for i in $(seq 40); do pg_isready -q && break; sleep 0.2; done
pg_isready -q
.venv/bin/python - <<'PY'
import os
from alembic import command
from alembic.config import Config

config = Config('alembic.ini')
config.set_main_option('sqlalchemy.url', f"postgresql+psycopg://postgres@127.0.0.1:{os.environ['PGPORT']}/viewport_bench")
command.upgrade(config, 'a1048a605d33')
PY
baseline=3baf1c80de33318505aa18b454bb940332205ae6
git show "$baseline:src/viewport/repositories/project_repository.py" > "$work/before_project.py"
git show "$baseline:src/viewport/repositories/gallery_repository.py" > "$work/before_gallery.py"
# Extract the embedded fixture and harness into the disposable working directory.
awk '/^```sql$/{p=1;next} /^```$/{p=0} p' docs/backend-performance-audit-sql.md > "$work/seed.sql"
awk '/^```python$/{p=1;next} /^```$/{p=0} p' docs/backend-performance-audit-sql.md > "$work/bench.py"
psql -Xf "$work/seed.sql"
# Required import-time settings only; no tokens are created or used.
export JWT_SECRET_KEY=local-unused-fixture-key-not-for-signing
export ADMIN_JWT_SECRET_KEY=local-unused-admin-fixture-key-not-for-signing
EXPLAIN=1 BENCH_SAMPLES=31 .venv/bin/python "$work/bench.py" dashboard dashboard-page-2
jq '.[0].plan | {execution_ms: ."Execution Time", plan: .Plan}' "$work/dashboard-after-6.json"
```

To run the exploratory scenarios, replace the dashboard arguments with `count size search-count search-size no-match` and use `BENCH_SAMPLES=9`. Plans are in `$work` until the shell exits.

## Verification

32 focused tests passed with `--require-docker`, zero skips, covering project and gallery owner listing/sorting, cover fallback, reorder, public share and appearance callers, and DB dependency lifetime. Ruff lint passed on both repositories and the test. The new repository test locks down tied timestamps and gallery positions, direct-only scope, a genuinely empty gallery, empty-key rank consumption, deletion, and activity from a newer failed photo. Focused mypy is not green: it reported the same three `func-returns-value` errors on unchanged `_finish_read(None)` call sites in the patched tree and in an archived baseline source tree.

```bash
export TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1 TESTCONTAINERS_CONNECTION_MODE=docker_host
.venv/bin/ruff check src/viewport/repositories/project_repository.py src/viewport/repositories/gallery_repository.py tests/test_project_repository.py
.venv/bin/pytest --require-docker -q \
  tests/test_project_repository.py tests/test_project_reorder_api.py \
  tests/test_db_lifecycle.py tests/test_project_api.py tests/test_gallery_api.py \
  tests/test_public_api.py tests/test_appearance_api.py \
  -k 'project_repository or reorder_api or db_lifecycle or test_list_projects_supports_sorting_fields_and_order or test_create_project_starts_empty_and_legacy_gallery_create_auto_wraps or test_list_galleries_with_galleries or test_list_galleries_pagination or test_list_galleries_supports_sort_by_photo_count or test_project_share_lists_cover_thumbnails or test_direct_and_project_previews_match_public_pages or test_hidden_project_cover_falls_back_to_public_tab'
```

<details>
<summary>Deterministic seed SQL</summary>

```sql
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO users (id, email, password_hash, created_at, is_admin, storage_quota)
SELECT md5('owner-' || o)::uuid, 'owner-' || o || '@example.invalid', 'not-a-login', '2026-01-01', false, 200000000000
FROM generate_series(0, 12) AS o;
CREATE TEMP TABLE seed_projects ON COMMIT DROP AS
SELECT o, p, md5(format('project-%s-%s', o, p))::uuid AS id
FROM generate_series(0, 12) AS o CROSS JOIN LATERAL generate_series(1, CASE WHEN o = 0 THEN 72 ELSE 24 END) AS p;
INSERT INTO projects (id, owner_id, name, created_at, shooting_date, manual_order, is_deleted)
SELECT id, md5('owner-' || o)::uuid,
       CASE WHEN p % 18 = 0 THEN 'Spring 100% ' ELSE 'Commission ' END || lpad(p::text, 3, '0'),
       timestamp '2026-01-01' + p * interval '1 day', date '2026-01-01' + p, p, p % 29 = 0
FROM seed_projects;
CREATE TEMP TABLE seed_galleries ON COMMIT DROP AS
SELECT s.*, g, md5(format('gallery-%s-%s-%s', o, p, g))::uuid AS gallery_id
FROM seed_projects s CROSS JOIN generate_series(1, 4) AS g
WHERE p % 17 <> 0;
INSERT INTO galleries (id, project_id, owner_id, name, created_at, shooting_date, project_position, project_visibility, is_deleted)
SELECT gallery_id, id, md5('owner-' || o)::uuid, 'Gallery ' || g,
       timestamp '2026-01-01' + p * interval '1 day', date '2026-01-01' + p, g / 2,
       CASE WHEN g = 1 THEN 'direct_only' ELSE 'listed' END, g = 4 AND p % 11 = 0
FROM seed_galleries;
INSERT INTO photos (id, gallery_id, object_key, display_name, thumbnail_object_key, file_size, uploaded_at, status)
SELECT md5(format('photo-%s-%s', gallery_id, n))::uuid, gallery_id,
       gallery_id || '/' || n || '.jpg', n || '.jpg',
       CASE WHEN n % 91 = 0 THEN '' ELSE gallery_id || '/thumbs/' || n || '.jpg' END,
       100000 + (7411 * n + p * 37) % 200000,
       timestamp '2026-01-01' + p * interval '1 day' + (n / 3) * interval '1 second',
       CASE WHEN n % 41 = 0 THEN 4 WHEN n % 53 = 0 THEN 3 ELSE 2 END
FROM seed_galleries CROSS JOIN LATERAL
    generate_series(1, CASE WHEN o = 0 THEN 470 + p % 12 * 57 + g * 23 ELSE 110 + p % 8 * 23 + g * 11 END) AS n
WHERE (g <> 4 OR p % 9 <> 0)
ORDER BY o, p, g, n;
UPDATE galleries SET cover_photo_id = md5(format('photo-%s-1', s.gallery_id))::uuid
FROM seed_galleries s WHERE galleries.id = s.gallery_id AND g = 1 AND p % 3 = 0;
UPDATE projects SET cover_photo_id = md5(format('photo-%s-2', s.gallery_id))::uuid
FROM seed_galleries s WHERE projects.id = s.id AND g = 2 AND p % 4 = 0;
INSERT INTO share_links (id, project_id, gallery_id, scope_type, is_active, views, zip_downloads, single_downloads, created_at, updated_at)
SELECT md5('project-share-' || id)::uuid, id, NULL, 'project', p % 7 <> 0, 0, 0, 0, timestamp '2026-06-01', timestamp '2026-06-02'
FROM seed_projects WHERE p % 3 = 0
UNION ALL
SELECT md5('gallery-share-' || gallery_id)::uuid, NULL, gallery_id, 'gallery', p % 7 <> 0, 0, 0, 0, timestamp '2026-06-01', timestamp '2026-06-02'
FROM seed_galleries WHERE p % 5 = 0 AND g = 1;
COMMIT;
VACUUM (ANALYZE);
SELECT count(*) AS projects FROM projects;
SELECT count(*) AS galleries FROM galleries;
SELECT count(*) AS photos FROM photos;
SELECT count(*) AS shares FROM share_links;
```

</details>

<details>
<summary>Paired Python harness</summary>

```python
import asyncio
import hashlib
import json
import os
import random
import runpy
import sys
from collections import defaultdict
from pathlib import Path
from statistics import median, quantiles
from time import perf_counter_ns
from types import SimpleNamespace
from uuid import UUID

from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from viewport.api.project import list_projects
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.project_repository import ProjectRepository
from viewport.schemas.gallery import SortOrder
from viewport.schemas.project import ProjectListQueryParams, ProjectListSortBy

HERE = Path(__file__).resolve().parent
OWNER = UUID(hashlib.md5(b'owner-0').hexdigest())
SIZE = 10
CASES = {
    'dashboard': (ProjectListSortBy.MANUAL_ORDER, SortOrder.ASC, None, 1),
    'dashboard-page-2': (ProjectListSortBy.MANUAL_ORDER, SortOrder.ASC, None, 2),
    'count': (ProjectListSortBy.PHOTO_COUNT, SortOrder.DESC, None, 2),
    'size': (ProjectListSortBy.TOTAL_SIZE_BYTES, SortOrder.ASC, None, 1),
    'search-count': (ProjectListSortBy.PHOTO_COUNT, SortOrder.DESC, '100%', 2),
    'search-size': (ProjectListSortBy.TOTAL_SIZE_BYTES, SortOrder.ASC, '100%', 1),
    'no-match': (ProjectListSortBy.PHOTO_COUNT, SortOrder.DESC, 'missing fixture match', 1),
}


class LocalSigning:
    async def generate_presigned_urls_batch(self, keys, *, expires_in):
        return {key: 'https://fixture.invalid/' + key for key in keys}


def statistics(samples):
    return f'{median(samples):.3f} ms med / {quantiles(samples, n=20, method="inclusive")[18]:.3f} ms p95'


async def main():
    engine = create_async_engine('postgresql+psycopg://', connect_args={'prepare_threshold': None})
    db_factory = async_sessionmaker(engine, expire_on_commit=False)
    queries = []
    started = 0

    @event.listens_for(engine.sync_engine, 'before_cursor_execute')
    def begin(conn, cursor, statement, params, context, many):
        nonlocal started
        started = perf_counter_ns()

    @event.listens_for(engine.sync_engine, 'after_cursor_execute')
    def finish(conn, cursor, statement, params, context, many):
        elapsed = (perf_counter_ns() - started) / 1e6
        queries.append((statement, params, elapsed))

    labels = ('before',) if os.environ.get('BASELINE_ONLY') == '1' else ('before', 'after')
    original_project = runpy.run_path(str(HERE / 'before_project.py'))['ProjectRepository']
    original_gallery = runpy.run_path(str(HERE / 'before_gallery.py'))['GalleryRepository']
    variants = {'before': (original_project, original_gallery), 'after': (ProjectRepository, GalleryRepository)}
    order_rng = random.Random(41101)

    async def run(label, args):
        sort_by, order, search, page = args
        queries.clear()
        start = perf_counter_ns()
        project_cls, gallery_cls = variants[label]
        async with db_factory() as db:
            response = await list_projects(
                repo=project_cls(db), gallery_repo=gallery_cls(db), current_user=SimpleNamespace(id=OWNER),
                s3_client=LocalSigning(), redis=None, list_query=ProjectListQueryParams(search=search, sort_by=sort_by, order=order),
                page=page, size=SIZE,
            )
        elapsed = (perf_counter_ns() - start) / 1e6
        return response.model_dump(mode='json'), elapsed, queries.copy()

    try:
        for scenario in sys.argv[1:] or CASES:
            args = CASES[scenario]
            expected = None
            totals = defaultdict(list)
            breakdown = defaultdict(lambda: defaultdict(list))
            statements = {}
            samples = int(os.environ.get('BENCH_SAMPLES', '21'))
            for sample in range(-2, samples):
                for label in order_rng.sample(labels, len(labels)):
                    payload, elapsed, sql = await run(label, args)
                    if expected is None:
                        expected = payload
                    assert payload == expected, (scenario, label)
                    assert payload['page'] == args[3] and payload['size'] == SIZE
                    want_total = {'search-count': 4, 'search-size': 4, 'no-match': 0}.get(scenario, 70)
                    assert payload['total'] == want_total, (scenario, payload['total'])
                    assert len(payload['projects']) == min(SIZE, max(0, want_total - SIZE * (args[3] - 1)))
                    if sample < 0:
                        continue
                    totals[label].append(elapsed)
                    for index, (statement, params, server_and_driver_ms) in enumerate(sql, 1):
                        key = (label, index)
                        breakdown[label][index].append(server_and_driver_ms)
                        statements[key] = statement, params
            for label in labels:
                print(f'{scenario} {label} {len(breakdown[label])} SQL statements: {statistics(totals[label])}', flush=True)
                for index, timings in breakdown[label].items():
                    statement, params = statements[label, index]
                    print(f'  {index}. {statistics(timings)} [{statement.splitlines()[0][:180]}]', flush=True)
                    if os.environ.get('EXPLAIN') == '1':
                        async with engine.connect() as conn:
                            plan = await conn.exec_driver_sql('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + statement, params)
                            out = [dict(sql=statement, plan=plan.scalar_one()[0])]
                            (HERE / f'{scenario}-{label}-{index}.json').write_text(json.dumps(out, indent=2))
    finally:
        await engine.dispose()


asyncio.run(main())
```

</details>

