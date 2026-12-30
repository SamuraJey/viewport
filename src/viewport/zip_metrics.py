from collections.abc import Iterator
from contextlib import contextmanager
from typing import Literal

from prometheus_client import Counter, Gauge, Histogram

ZipScope = Literal["owner", "share"]
ZipOutcome = Literal[
    "completed",
    "error",
    "cancelled",
    "disconnect",
    "subject_busy",
    "process_busy",
    "invalid_wait",
    "send_timeout",
    "no_progress",
    "lease_lost",
    "prepare_error",
    "prepare_timeout",
]

ZIP_ATTEMPTS = Counter("viewport_zip_attempts_total", "ZIP response admission attempts.", ("scope",))
ZIP_GATE = Counter("viewport_zip_gate_total", "ZIP HTTP rate and waiting-room decisions.", ("scope", "stage", "outcome"))
ZIP_ACTIVE = Gauge("viewport_zip_active", "ZIP permits holding a local slot, including preparation.", ("scope",))
ZIP_STREAMING = Gauge("viewport_zip_streaming", "ZIP responses sending an archive after successful headers.", ("scope",))
ZIP_OUTCOMES = Counter("viewport_zip_outcomes_total", "Terminal outcomes for ZIP admission attempts.", ("scope", "outcome"))
ZIP_BYTES = Counter("viewport_zip_bytes_total", "ZIP bytes handed to the ASGI server.", ("scope",))
ZIP_FILES = Counter("viewport_zip_files_total", "ZIP entries generated, including entries in interrupted archives.", ("scope",))
ZIP_PREPARE = Histogram("viewport_zip_prepare_seconds", "Elapsed time preparing the ZIP manifest before streaming.", ("scope",))
ZIP_DURATION = Histogram(
    "viewport_zip_duration_seconds",
    "Elapsed time from local ZIP slot acquisition to release.",
    ("scope", "outcome"),
    buckets=(0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 900, 1800, 3600),
)
_ZIP_S3_LATENCY = Histogram(
    "viewport_zip_s3_latency_seconds",
    "Elapsed time per ZIP S3 GET or body read, including failed calls.",
    ("operation",),
    buckets=(0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30),
)
ZIP_S3_GET = _ZIP_S3_LATENCY.labels("get")
ZIP_S3_READ = _ZIP_S3_LATENCY.labels("read")


@contextmanager
def measure_zip_preparation(scope: ZipScope) -> Iterator[None]:
    with ZIP_PREPARE.labels(scope).time():
        yield
