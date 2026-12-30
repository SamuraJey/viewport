# Local ZIP A/B benchmark

Run with the project’s Python dev environment and a local Linux Docker daemon. A is the pre-change `src/` snapshot (including uncommitted files); B is the candidate source. The command does not read the project `.env`, use existing databases or buckets, or mount deployment configuration. It starts and removes its own Postgres 17, RustFS 1.0.6, Valkey 9 and Traefik 3.6 containers. Each app has a separate migrated database and uses the same objects. Raw timings and image IDs are written outside the repo.

```sh
uv run --no-sync python scripts/benchmark_zip.py \
  --a-src /tmp/viewport-zip-A/src --b-src src \
  --repeats 8 --concurrency 2 --output /tmp/viewport-zip-ab.json
```

Two shapes have the same 6 MiB payload per gallery: 96 × 64 KiB and 3 × 2 MiB, each with one file labeled as video. Payloads are deterministic random bytes (a model for incompressible media), not encoded images or videos. Publication metadata is populated, but downloads use original quality. The project share spans both galleries. Real owner form POST and public GET/HEAD, estimate requests, and an authenticated `GET /me` probe are sent through Traefik HTTPS and directly to Uvicorn over HTTP. Traefik uses a generated default certificate, and only its loopback client disables certificate verification. Proxy and direct measurements therefore differ in both routing and TLS.

Each variant/path gets a full unreported warm-up. Subsequent batches alternate A→B/B→A and reverse proxy/direct ordering on every repeat. The app workers are separate, single Uvicorn processes. Concurrent batches launch two public downloads of the same share; `/me` probes begin when the first member payload arrives and repeat with a 10 ms gap while the group is still downloading. The client buffers each scaled archive for validation. Each archive is checked after its network timing for ZIP CRC, exact payload SHA-256, filenames and member order. Estimates are checked against seeded counts and sizes, and HEAD must return 204.

HTTP header time is distinct from the first byte of the ZIP body (which can be just a local ZIP header), and from the first member data byte past the complete ZIP local header. These are client-observed milestones, not server/S3 timings; multiple milestones can arrive in the same receive chunk. Total time is request start to last body byte; throughput divides transferred ZIP bytes by that time. Concurrent aggregate throughput spans batch start to the latest download finish. p95 is nearest-rank; for eight samples it is the maximum. CPU and RSS are Linux process counters for the full mixed workload, not storage or database costs. VmHWM is cumulative across the run; it is not a per-batch maximum.

## First candidate and regression diagnosis

The first candidate reduced serialized HTTPS ZIP times but regressed two simultaneous large-file downloads: median aggregate throughput 83.05 → 71.12 MiB/s over HTTPS and 94.87 → 76.95 MiB/s direct. Loaded `/me` p95 rose from 15.51 → 46.90 ms over HTTPS and 14.40 → 53.72 ms direct. The direct regression rules out Traefik as the sole explanation. First-run raw samples: `/tmp/viewport-zip-ab-first.json`.

A narrow direct-only loop reproduced the same regression. Isolating async S3 work onto another event loop restored `/me` latency but not throughput. The production fix uses a bounded worker pool for blocking ZIP storage I/O. In an eight-repeat narrow comparison, original / first candidate / final candidate median batch throughput was 93.43 / 78.19 / 98.25 MiB/s; `/me` p95 was 13.96 / 43.05 / 14.88 ms (32 / 21 / 27 probes), and the final candidate averaged 9 S3 reads per ZIP versus 12 for the first candidate. Raw narrow samples: `/tmp/viewport-zip-narrow-production.json`.

## Final candidate results

Intel Core Ultra 5 125H (18 logical CPUs), x86-64 Linux 7.3.11-arch1-2/glibc 2.44, Docker 29.10.2 (cgroup v2), Python 3.14.6, Uvicorn 0.58.0 and httpx2 2.18.4. Traefik 3.6.25 had a Docker limit of 350,000,000 NanoCPUs and 134,217,728 bytes. Raw samples and container image IDs: `/tmp/viewport-zip-ab.json`.

Each cell is **median/p95**, with A → B comparisons where shown. Times are milliseconds. `n` applies per variant/path; throughput p95 is a *high* rate, not a slow-tail measure. Use the total-time p95 for the slow tail.

### Estimates and preflight (`n = 8`)

| Operation | n | HTTPS A | HTTPS B | Direct A | Direct B |
|---|---:|---:|---:|---:|---:|
| small/owner estimate | 8 | 24.38/25.65 | 22.71/26.32 | 19.27/24.46 | 15.48/19.86 |
| small/public estimate | 8 | 21.51/24.31 | 22.10/27.39 | 21.25/24.01 | 21.11/23.51 |
| large/owner estimate | 8 | 16.91/19.13 | 15.76/18.18 | 16.89/17.87 | 14.59/16.13 |
| large/public estimate | 8 | 21.63/23.93 | 21.48/23.40 | 20.57/22.32 | 21.52/22.22 |
| Project estimate | 8 | 27.52/29.06 | 21.41/23.74 | 26.23/30.41 | 20.52/23.84 |
| Small HEAD | 8 | 20.50/22.90 | 17.78/21.86 | 19.73/22.62 | 16.72/17.78 |
| Large HEAD | 8 | 20.30/23.11 | 18.21/20.25 | 18.24/19.99 | 16.32/18.63 |
| Project HEAD | 8 | 29.24/32.62 | 17.23/19.87 | 26.36/27.77 | 16.73/18.06 |

### Serial ZIP requests (`n = 8`)

| ZIP route | Path | HTTP headers A → B | ZIP byte A → B | Member byte A → B | Total A → B | MiB/s A → B |
|---|---|---:|---:|---:|---:|---:|
| Small owner | HTTPS | 18.3/21.3 → 21.2/23.0 | 18.7/21.7 → 23.3/26.0 | 24.7/26.8 → 23.4/26.0 | 497.6/545.6 → 394.5/428.7 | 12.1/13.3 → 15.2/16.0 |
| Small owner | Direct | 17.8/19.4 → 20.1/25.4 | 18.1/19.7 → 23.1/27.9 | 23.8/25.7 → 23.2/28.0 | 495.0/514.1 → 400.8/439.1 | 12.1/12.6 → 15.0/15.3 |
| Small public | HTTPS | 33.1/36.8 → 36.3/46.5 | 33.5/37.4 → 38.8/50.0 | 38.7/43.3 → 39.0/50.0 | 484.8/503.0 → 420.1/449.1 | 12.4/14.0 → 14.3/14.9 |
| Small public | Direct | 31.9/34.8 → 35.6/39.6 | 32.2/35.1 → 38.3/41.9 | 38.3/41.2 → 38.4/42.2 | 496.4/553.2 → 387.0/420.6 | 12.1/12.9 → 15.5/16.3 |
| Large owner | HTTPS | 15.3/17.7 → 24.1/26.4 | 15.6/18.0 → 33.6/36.9 | 30.5/32.3 → 33.9/37.1 | 93.8/100.3 → 81.2/85.2 | 64.0/68.2 → 73.9/78.9 |
| Large owner | Direct | 13.8/16.4 → 23.2/24.2 | 14.0/16.7 → 31.6/33.3 | 30.2/32.2 → 32.2/34.1 | 89.1/100.2 → 74.5/78.8 | 67.4/71.6 → 80.6/85.3 |
| Large public | HTTPS | 28.7/31.8 → 39.0/45.1 | 29.1/32.3 → 47.3/54.2 | 43.6/48.3 → 47.8/54.4 | 102.2/113.3 → 93.9/97.5 | 58.7/60.9 → 63.9/65.7 |
| Large public | Direct | 27.2/30.8 → 39.1/42.6 | 27.6/31.3 → 48.2/52.0 | 43.3/48.1 → 48.6/52.4 | 97.2/107.9 → 87.3/90.6 | 61.7/63.7 → 68.7/71.9 |
| Project public | HTTPS | 38.8/43.6 → 38.7/42.7 | 39.1/44.1 → 40.9/45.0 | 44.7/49.5 → 41.3/45.0 | 549.0/588.9 → 477.9/541.5 | 21.9/24.4 → 25.1/25.7 |
| Project public | Direct | 37.6/41.2 → 38.5/42.5 | 37.9/41.6 → 40.9/45.8 | 44.1/47.4 → 41.0/45.9 | 531.4/575.5 → 445.6/469.5 | 22.6/26.3 → 27.0/28.6 |

### Concurrent downloads, API and process cost

Sample counts are listed in column order where they differ. App CPU is consumed CPU time per mixed workload batch.

| Operation | n | HTTPS A | HTTPS B | Direct A | Direct B |
|---|---:|---:|---:|---:|---:|
| Idle `/me` | 8 | 10.37/12.08 | 10.52/11.06 | 9.15/10.35 | 9.98/11.65 |
| Small loaded `/me` | 292/275/304/289 | 13.43/16.65 | 14.98/21.03 | 12.51/16.09 | 14.17/18.40 |
| Small concurrent ZIP total | 16 | 913.54/984.76 | 921.89/1053.30 | 921.19/960.48 | 930.47/1052.07 |
| Small batch MiB/s | 8 | 13.14/13.55 | 12.90/13.19 | 12.99/13.46 | 12.90/13.19 |
| Large loaded `/me` | 36/33/32/24 | 12.92/18.95 | 11.57/16.50 | 10.99/13.59 | 12.09/14.37 |
| Large concurrent ZIP total | 16 | 151.03/164.16 | 149.75/172.28 | 122.43/135.02 | 113.46/123.98 |
| Large batch MiB/s | 8 | 79.03/85.51 | 79.03/91.05 | 96.22/99.34 | 102.11/109.77 |
| App cpu_ms | 8 | 2365.00/2480.00 | 2520.00/2740.00 | 2390.00/2430.00 | 2495.00/2600.00 |
| App rss_mib | 8 | 193.15/193.16 | 198.06/198.17 | 193.14/193.16 | 198.06/198.16 |
| App hwm_mib | 8 | 193.15/193.16 | 198.06/198.17 | 193.14/193.16 | 198.06/198.16 |

Proxy CPU was 260/280 → 190/210 ms per batch, RSS 91.73/92.04 → 91.63/92.03 MiB, and sampled cgroup throttled time 0/0 → 0/0 ms (`n = 8`). All estimate, HEAD and archive validations passed for both variants and both paths.

**What improved:** Through HTTPS, median project estimate fell 22% and project HEAD 41%; serial ZIP totals fell 8–21%. The original large-file concurrency regression did not recur at its former magnitude: aggregate HTTPS median throughput was unchanged and direct improved 6%; loaded `/me` p95 fell 13% on HTTPS and rose 6% direct. Large ZIP transfer rates through HTTPS remained below direct rates, but those paths differ in both routing and TLS, and no batch recorded cgroup throttling.

**Remaining regressions:** Two small-file ZIPs gained no aggregate throughput and their p95 totals rose 7% over HTTPS and 10% direct. Small-file loaded `/me` p95 rose 26% over HTTPS and 14% direct. For serial HTTPS large-public ZIPs, HTTP headers and ZIP bytes arrived considerably later; A could send a ZIP header before opening S3. Actual first member data also arrived later (median +4.3 ms, p95 +6.1 ms). Mixed-workload app CPU increased 4–7% at median and RSS increased about 5 MiB while proxy CPU dropped. Small public estimate HTTPS p95 also increased by 3.1 ms. These tradeoffs preclude a blanket no-regressions conclusion.

This warm loopback run uses one app worker per version and a local store, deterministic payloads, an unshaped client, and no remote storage delay or competing workloads. It does not measure first-cold request, actual browser behavior, failure/retry paths, slow clients, whole project fleet limits, production deployment overhead, or how the results extrapolate to larger galleries. Concurrent probes are sampled while active, not issued at a fixed rate; fewer probes can reflect shorter batches or slower individual requests. Treat p95 as descriptive, not a production SLO or proof of statistical significance.
