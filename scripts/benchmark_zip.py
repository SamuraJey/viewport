#!/usr/bin/env python3
"""Compare two ZIP implementations on Linux with local Docker and the project venv."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import io
import json
import math
import os
import platform
import random
import secrets
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile
from collections import defaultdict
from collections.abc import Callable
from contextlib import AsyncExitStack, ExitStack
from dataclasses import dataclass
from pathlib import Path

import httpx2 as httpx

MIB = 1024**2
IMAGES = {"db": "postgres:17-alpine", "s3": "rustfs/rustfs:1.0.6", "cache": "valkey/valkey:9-alpine", "proxy": "traefik:v3.6"}
SHAPES = {"small": (96, 64 * 1024), "large": (3, 2 * MIB)}
OWNER = uuid.UUID(int=1)
PROJECT = uuid.UUID(int=2)
GALLERIES = {name: uuid.UUID(int=i) for i, name in enumerate(SHAPES, 3)}
SHARES = {name: uuid.UUID(int=i) for i, name in enumerate((*SHAPES, "project"), 5)}
BUCKET = "viewport-zip-bench"
PASSWORD_HASH = "synthetic-user-no-login"
DOCKER = ["docker", "--host", "unix:///var/run/docker.sock"]
ROOT = Path(__file__).resolve().parent.parent
type Samples = dict[str, dict[str, list[dict[str, float]]]]
type Summary = dict[str, dict[str, dict[str, dict[str, float]]]]


def retry(probe: Callable[[], object], description: str) -> None:
    deadline = time.monotonic() + 20
    while True:
        try:
            if probe():
                return
        except OSError, httpx.TransportError, subprocess.CalledProcessError:
            pass
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Timed out starting {description}")
        time.sleep(0.1)


def docker(*args: str) -> str:
    return subprocess.check_output([*DOCKER, *args], text=True).strip()


def container(stack: ExitStack, service: str, *args: str) -> str:
    name = f"viewport-zip-bench-{service}-{secrets.token_hex(4)}"
    cid = docker("run", "--rm", "-d", "--name", name, *args)
    stack.callback(docker, "stop", "-t", "1", cid)
    return cid


def port(cid: str, internal: int) -> int:
    return int(docker("port", cid, f"{internal}/tcp").rsplit(":", 1)[1])


def free_ports(count: int) -> list[int]:
    with ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(count)]
        for sock in sockets:
            sock.bind(("127.0.0.1", 0))
        return [sock.getsockname()[1] for sock in sockets]


def seed(upload: bool) -> dict:
    import jwt
    from alembic import command
    from alembic.config import Config
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    from viewport.auth_utils import password_token_fingerprint
    from viewport.models.db import get_database_url
    from viewport.models.gallery import Gallery, Photo, PhotoUploadStatus
    from viewport.models.project import Project
    from viewport.models.sharelink import ShareLink
    from viewport.models.user import User
    from viewport.s3_utils import get_s3_client

    rng = random.Random(884743)
    s3 = get_s3_client() if upload else None
    if s3:
        s3.create_bucket(Bucket=BUCKET)
    expected = {}
    config = Config()
    config.set_main_option("script_location", str(Path(os.environ["PYTHONPATH"]) / "viewport/alembic"))
    config.set_main_option("sqlalchemy.url", get_database_url())
    command.upgrade(config, "head")
    engine = create_engine(get_database_url())
    with Session(engine) as db:
        db.add_all([User(id=OWNER, email="zip-bench@example.com", password_hash=PASSWORD_HASH), Project(id=PROJECT, owner_id=OWNER, name="ZIP benchmark")])
        db.flush()
        for pos, (label, (count, size)) in enumerate(SHAPES.items()):
            gid = GALLERIES[label]
            db.add(Gallery(id=gid, owner_id=OWNER, project_id=PROJECT, project_position=pos, name=label))
            db.flush()
            db.add(ShareLink(id=SHARES[label], gallery_id=gid))
            manifest = []
            for i in range(count):
                video = i == count - 1
                stem = f"file-{i:03}"
                filename = f"{stem}.{'mp4' if video else 'jpg'}"
                key = f"{label}/{filename}"
                publication_key = None if video else f"{label}/{stem}_publication.jpg"
                payload = rng.randbytes(size)
                if s3:
                    s3.put_object(Bucket=BUCKET, Key=key, Body=payload)
                    if publication_key:
                        s3.put_object(Bucket=BUCKET, Key=publication_key, Body=payload[: size // 4])
                db.add(
                    Photo(
                        id=uuid.UUID(int=1000 + pos * 100 + i),
                        gallery_id=gid,
                        display_name=filename,
                        object_key=key,
                        thumbnail_object_key=f"{key}.avif",
                        status=PhotoUploadStatus.SUCCESSFUL,
                        file_size=size,
                        media_type="video" if video else "image",
                        publication_object_key=publication_key,
                        publication_file_size=size // 4 if publication_key else None,
                    )
                )
                manifest.append((filename, hashlib.sha256(payload).hexdigest()))
            expected[label] = manifest
        db.add(ShareLink(id=SHARES["project"], project_id=PROJECT, scope_type="project"))
        db.commit()
    token = jwt.encode({"sub": str(OWNER), "type": "access", "pwd": password_token_fingerprint(PASSWORD_HASH)}, os.environ["JWT_SECRET_KEY"], algorithm="HS256")
    return {"token": token, "expected": expected}


@dataclass(frozen=True)
class App:
    port: int
    pid: int
    token: str


def start_app(stack: ExitStack, work: Path, label: str, src: Path, bind: int, env: dict[str, str], upload: bool) -> tuple[App, dict]:
    env = {**env, "PYTHONPATH": str(src), "POSTGRES_DB": f"bench_{label.lower()}"}
    seed_output = work / f"seed-{label}.json"
    logs = stack.enter_context((work / f"app-{label}.log").open("w+"))
    try:
        subprocess.run([sys.executable, __file__, "--seed", str(seed_output), str(int(upload))], check=True, stdout=logs, stderr=logs, cwd=work, env=env)
        fixtures = json.loads(seed_output.read_text())
        proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "viewport.main:app", "--host", "127.0.0.1", "--port", str(bind), "--no-access-log"], stdout=logs, stderr=logs, cwd=work, env=env)
        stack.callback(stop_app, proc)
        retry(lambda: httpx.get(f"http://127.0.0.1:{bind}/", timeout=0.5, trust_env=False).status_code == 200, f"app {label}")
    except RuntimeError, subprocess.CalledProcessError:
        logs.seek(0)
        sys.stderr.write(logs.read())
        raise
    return App(bind, proc.pid, fixtures["token"]), fixtures["expected"]


def stop_app(proc: subprocess.Popen) -> None:
    proc.terminate()
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


@dataclass(frozen=True)
class Result:
    metrics: dict[str, float]
    finished_at: float
    body: bytes


async def request(client: httpx.AsyncClient, method: str, path: str, *, status: int = 200, body_started: asyncio.Event | None = None, **kwargs) -> Result:
    start = time.perf_counter()
    async with client.stream(method, path, **kwargs) as response:
        headers = time.perf_counter() - start
        if response.status_code != status:
            raise RuntimeError(f"{method} {path}: {response.status_code}: {(await response.aread())[:512]!r}")
        first_zip = first_payload = None
        is_zip = response.headers.get("content-type") == "application/zip"
        buf = io.BytesIO()
        local_header_size = None
        async for chunk in response.aiter_raw():
            seen = time.perf_counter() - start
            if is_zip and first_zip is None:
                first_zip = seen
            buf.write(chunk)
            if is_zip and first_payload is None:
                if local_header_size is None and buf.tell() >= 30:
                    with buf.getbuffer() as data:
                        if data[:4] != b"PK\x03\x04":
                            raise ValueError(f"{path}: missing ZIP local file header")
                        name_len, extra_len = struct.unpack_from("<HH", data, 26)
                    local_header_size = 30 + name_len + extra_len
                if local_header_size is not None and buf.tell() > local_header_size:
                    first_payload = seen
                    if body_started:
                        body_started.set()
        finished_at = time.perf_counter()
    total = finished_at - start
    body = buf.getvalue()
    metrics = {"headers_ms": headers * 1000, "total_ms": total * 1000}
    if is_zip:
        if first_payload is None or first_zip is None:
            raise ValueError(f"{path}: missing ZIP member data")
        metrics |= {"zip_first_byte_ms": first_zip * 1000, "member_first_byte_ms": first_payload * 1000, "mib_per_s": len(body) / MIB / total}
    return Result(metrics=metrics, body=body, finished_at=finished_at)


def validate_zip(body: bytes, expected: list) -> None:
    with zipfile.ZipFile(io.BytesIO(body)) as archive:
        # Reading each entry to EOF also checks its CRC in zipfile.
        actual = [[name, hashlib.sha256(archive.read(name)).hexdigest()] for name in archive.namelist()]
    if actual != expected:
        raise ValueError("ZIP member names, order or bytes differed from the seed manifest")


def validate_estimate(body: bytes, *shapes: str) -> None:
    counts = [SHAPES[shape] for shape in shapes]
    expected = {
        "image_count": sum(n - 1 for n, _ in counts),
        "video_count": len(counts),
        "available_video_count": len(counts),
        "original_size_bytes": sum(n * size for n, size in counts),
        "publication_size_bytes": sum((n - 1) * (size // 4) + size for n, size in counts),
        "publication_pending_count": 0,
    }
    if json.loads(body) != expected:
        raise ValueError(f"Estimate mismatch: {body!r} != {expected}")


def process_sample(pid: int) -> tuple[float, int, int]:
    proc = Path(f"/proc/{pid}")
    stat = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    status = {line.split(":", 1)[0]: int(line.split()[1]) for line in (proc / "status").read_text().splitlines() if line.startswith(("VmRSS:", "VmHWM:"))}
    return (int(stat[11]) + int(stat[12])) * 1000 / os.sysconf("SC_CLK_TCK"), status["VmRSS"], status["VmHWM"]


def proxy_throttling(pid: int) -> float | None:
    for line in Path(f"/proc/{pid}/cgroup").read_text().splitlines():
        if line.startswith("0::"):
            stats = Path("/sys/fs/cgroup") / line[3:].lstrip("/") / "cpu.stat"
            if stats.is_file():
                return int(dict(row.split() for row in stats.read_text().splitlines())["throttled_usec"]) / 1000
    return None


async def measure(apps: dict[str, App], proxy_port: int, proxy_pid: int, expected: dict, repeats: int, concurrency: int) -> Samples:
    samples: Samples = defaultdict(lambda: defaultdict(list))
    async with AsyncExitStack() as stack:
        clients = {
            (label, via): await stack.enter_async_context(
                httpx.AsyncClient(
                    base_url=f"https://127.0.0.1:{proxy_port}" if via == "proxy" else f"http://127.0.0.1:{app.port}",
                    headers={"Host": f"zip-{label.lower()}.localhost"},
                    trust_env=False,
                    timeout=15,
                    verify=via != "proxy",  # Local Traefik uses its generated cert.
                )
            )
            for label, app in apps.items()
            for via in ("proxy", "direct")
        }

        async def sample(label: str, via: str, record: bool) -> None:
            app, client = apps[label], clients[label, via]
            series = samples[f"{via}/{label}"] if record else defaultdict(list)
            before = process_sample(app.pid)
            proxy_before = process_sample(proxy_pid) if via == "proxy" else None
            throttling_before = proxy_throttling(proxy_pid) if via == "proxy" else None
            auth = {"Authorization": f"Bearer {app.token}"}

            async def one(key: str, method: str, path: str, **kwargs) -> Result:
                result = await request(client, method, path, **kwargs)
                series[key].append(result.metrics)
                return result

            for shape in SHAPES:
                owner = f"/galleries/{GALLERIES[shape]}/download/all"
                public = f"/s/{SHARES[shape]}/download/all"
                for scope, base in (("owner", owner), ("public", public)):
                    validate_estimate((await one(f"{shape}/{scope}_estimate", "GET", base + "/estimate", headers=auth if scope == "owner" else {})).body, shape)
                    if scope == "public":
                        await one(f"{shape}/public_head", "HEAD", base, status=204)
                    result = await one(f"{shape}/{scope}_zip", "POST" if scope == "owner" else "GET", base, **({"data": {"access_token": app.token}} if scope == "owner" else {}))
                    validate_zip(result.body, expected[shape])
            project = f"/s/{SHARES['project']}/download/all"
            validate_estimate((await one("project/public_estimate", "GET", project + "/estimate")).body, *SHAPES)
            await one("project/public_head", "HEAD", project, status=204)
            zip_result = await one("project/public_zip", "GET", project)
            validate_zip(zip_result.body, [[f"{shape} - {name}", digest] for shape in SHAPES for name, digest in expected[shape]])

            await one("idle/api_me", "GET", "/me", headers=auth)
            for shape in SHAPES:
                public = f"/s/{SHARES[shape]}/download/all"
                body_started = asyncio.Event()
                group_start = time.perf_counter()
                group = asyncio.gather(*(request(client, "GET", public, body_started=body_started) for _ in range(concurrency)))
                start_probe = asyncio.create_task(body_started.wait())
                try:
                    pending: set[asyncio.Future] = {group, start_probe}
                    await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                    while not group.done():
                        await one(f"{shape}/concurrent_api_me", "GET", "/me", headers=auth)
                        await asyncio.wait({group}, timeout=0.01)
                    results = await group
                finally:
                    start_probe.cancel()
                elapsed = max(result.finished_at for result in results) - group_start
                series[f"{shape}/concurrent_batch"].append({"total_ms": elapsed * 1000, "mib_per_s": sum(len(r.body) for r in results) / MIB / elapsed})
                for result in results:
                    series[f"{shape}/concurrent_zip"].append(result.metrics)
                    validate_zip(result.body, expected[shape])

            def record_process(key: str, pid: int, previous: tuple[float, int, int]) -> None:
                after = process_sample(pid)
                series[key].append({"cpu_ms": after[0] - previous[0], "rss_mib": after[1] / 1024, "hwm_mib": after[2] / 1024})

            record_process("app_process", app.pid, before)
            if proxy_before:
                record_process("proxy_process", proxy_pid, proxy_before)
                throttling_after = proxy_throttling(proxy_pid)
                if throttling_before is not None and throttling_after is not None:
                    series["proxy_process"][-1]["throttled_ms"] = throttling_after - throttling_before

        for via in ("proxy", "direct"):
            for label in apps:
                await sample(label, via, record=False)
        for repeat in range(repeats):
            for via in ("proxy", "direct") if repeat % 2 == 0 else ("direct", "proxy"):
                for label in ("A", "B") if repeat % 2 == 0 else ("B", "A"):
                    await sample(label, via, record=True)
            sys.stderr.write(f"Completed warm A/B repeat {repeat + 1}/{repeats}\n")
    return samples


def summarize(samples: Samples) -> Summary:
    summary: Summary = {}
    for variant, series in samples.items():
        summary[variant] = {}
        for operation, rows in series.items():
            metrics = {metric: sorted(row[metric] for row in rows) for metric in rows[0]}
            summary[variant][operation] = {
                metric: {"n": len(values), "median": round(statistics.median(values), 3), "p95": round(values[math.ceil(len(values) * 0.95) - 1], 3)} for metric, values in metrics.items()
            }
    return summary


def main() -> None:
    if len(sys.argv) == 4 and sys.argv[1] == "--seed":
        if (
            os.environ.get("POSTGRES_HOST") != "127.0.0.1"
            or os.environ.get("POSTGRES_DB") not in {"bench_a", "bench_b"}
            or not os.environ.get("S3_ENDPOINT", "").startswith("http://127.0.0.1:")
            or os.environ.get("S3_BUCKET") != BUCKET
        ):
            raise RuntimeError("Seed subprocess requires the disposable loopback benchmark services")
        Path(sys.argv[2]).write_text(json.dumps(seed(sys.argv[3] == "1")))
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--a-src", type=Path, required=True, help="Baseline src directory (including viewport/)")
    parser.add_argument("--b-src", type=Path, default=ROOT / "src", help="Candidate src directory")
    parser.add_argument("--repeats", type=int, default=8)
    parser.add_argument("--concurrency", type=int, default=2, help="Same-share downloads per concurrent batch")
    parser.add_argument("--output", type=Path, required=True, help="Write raw and summarized samples as JSON")
    args = parser.parse_args()
    if args.repeats < 1 or args.concurrency < 2:
        parser.error("requires one or more repeats and at least two concurrent downloads")
    srcs = {"A": args.a_src.resolve(strict=True), "B": args.b_src.resolve(strict=True)}
    for path in srcs.values():
        if not (path / "viewport/main.py").is_file():
            parser.error(f"Not a Viewport source directory: {path}")

    with ExitStack() as stack:
        work = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="viewport-zip-bench-")))
        password = secrets.token_hex(16)
        db = container(stack, "db", "-p", "127.0.0.1::5432", "-e", f"POSTGRES_PASSWORD={password}", IMAGES["db"])
        s3 = container(stack, "s3", "-p", "127.0.0.1::9000", "-e", "RUSTFS_ACCESS_KEY=zipbench", "-e", f"RUSTFS_SECRET_KEY={password}", IMAGES["s3"])
        cache = container(stack, "cache", "-p", "127.0.0.1::6379", IMAGES["cache"])
        s3_endpoint = f"http://127.0.0.1:{port(s3, 9000)}"
        retry(lambda: docker("exec", db, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"), "Postgres")
        retry(lambda: httpx.get(f"{s3_endpoint}/health", timeout=0.5, trust_env=False).status_code == 200, "RustFS")
        retry(lambda: docker("exec", cache, "valkey-cli", "ping") == "PONG", "Valkey")
        env = {
            "PATH": os.defpath,
            "HOME": str(work),
            "PYTHONDONTWRITEBYTECODE": "1",
            "AWS_EC2_METADATA_DISABLED": "true",
            "POSTGRES_USER": "postgres",
            "POSTGRES_PASSWORD": password,
            "POSTGRES_HOST": "127.0.0.1",
            "POSTGRES_PORT": str(port(db, 5432)),
            "S3_ENDPOINT": s3_endpoint,
            "S3_ACCESS_KEY": "zipbench",
            "S3_SECRET_KEY": password,
            "S3_BUCKET": BUCKET,
            "REDIS_URL": f"redis://127.0.0.1:{port(cache, 6379)}/0",
            "JWT_SECRET_KEY": secrets.token_hex(32),
            "ADMIN_JWT_SECRET_KEY": secrets.token_hex(32),
        }
        a_port, b_port, proxy_port = free_ports(3)
        apps = {}
        expected = None
        for label, bind in (("A", a_port), ("B", b_port)):
            docker("exec", db, "createdb", "-U", "postgres", f"bench_{label.lower()}")
            apps[label], manifest = start_app(stack, work, label, srcs[label], bind, env, upload=label == "A")
            if expected is not None and manifest != expected:
                raise ValueError("The two variants were not seeded with the same media")
            expected = manifest
        assert expected is not None
        # Traefik reads this disposable file only; no Docker socket or app config mount.
        proxy_conf = work / "routes.toml"
        proxy_conf.write_text(
            "\n".join(
                f'[http.routers.{label}]\nentryPoints = ["bench"]\nrule = "Host(`zip-{label.lower()}.localhost`)"\n'
                f'service = "{label}"\n[http.routers.{label}.tls]\n'
                f'[[http.services.{label}.loadBalancer.servers]]\nurl = "http://127.0.0.1:{app.port}"\n'
                for label, app in apps.items()
            )
        )
        proxy = container(
            stack,
            "proxy",
            "--network",
            "host",
            "--cpus",
            "0.35",
            "--memory",
            "128m",
            "-v",
            f"{proxy_conf}:/etc/bench/routes.toml:ro",
            IMAGES["proxy"],
            f"--entrypoints.bench.address=127.0.0.1:{proxy_port}",
            "--providers.file.filename=/etc/bench/routes.toml",
        )
        try:
            retry(lambda: httpx.get(f"https://127.0.0.1:{proxy_port}/", headers={"Host": "zip-a.localhost"}, timeout=0.5, trust_env=False, verify=False).status_code == 200, "Traefik")
        except RuntimeError:
            sys.stderr.write(docker("logs", proxy))
            raise
        proxy_pid, cpu_limit, memory_limit = map(int, docker("inspect", "-f", "{{.State.Pid}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}", proxy).split())
        sys.stderr.write("Local PostgreSQL, RustFS, Valkey, both apps, and Traefik ready.\n")
        try:
            samples = asyncio.run(measure(apps, proxy_port, proxy_pid, expected, args.repeats, args.concurrency))
        except Exception:
            for label in apps:
                sys.stderr.write((work / f"app-{label}.log").read_text()[-12000:])
            raise
        args.output.write_text(
            json.dumps(
                {
                    "images": {name: docker("image", "inspect", "-f", "{{.Id}}", image) for name, image in IMAGES.items()},
                    "sources": {label: str(path) for label, path in srcs.items()},
                    "platform": platform.platform(),
                    "python": platform.python_version(),
                    "shapes": SHAPES,
                    "repeats": args.repeats,
                    "concurrency": args.concurrency,
                    "proxy_nano_cpus": cpu_limit,
                    "proxy_memory_bytes": memory_limit,
                    "summary": summarize(samples),
                    "samples": samples,
                },
                indent=2,
            )
            + "\n"
        )


if __name__ == "__main__":
    main()
