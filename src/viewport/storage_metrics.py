"""Storage metrics use only fixed operation names and outcomes, never resource identifiers."""

import time
from collections.abc import Iterator
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from typing import Literal

from prometheus_client import Counter, Histogram

PRESIGNED_CACHE_LOOKUPS = Counter(
    "viewport_presigned_cache_lookups_total",
    "Presigned GET URL lookups per requested key, including batch reads.",
    labelnames=("outcome",),
)
REDIS_OPERATIONS = Counter(
    "viewport_redis_operations_total",
    "Redis command, script and pipeline attempts.",
    labelnames=("operation", "outcome"),
)
REDIS_DURATION = Histogram(
    "viewport_redis_operation_duration_seconds",
    "Elapsed time per Redis operation, including failures.",
    labelnames=("operation",),
    buckets=(0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5),
)
S3_OPERATIONS = Counter(
    "viewport_s3_operations_total",
    "S3 operation attempts, including local presigning and individual batch deletes.",
    labelnames=("operation", "outcome"),
)
S3_DURATION = Histogram(
    "viewport_s3_operation_duration_seconds",
    "Elapsed time per S3 operation, including failures.",
    labelnames=("operation",),
    buckets=(0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120),
)

type S3Operation = Literal[
    "put_bucket_cors",
    "upload_fileobj",
    "put_object",
    "download_fileobj",
    "delete_object",
    "file_exists",
    "head_object",
    "copy_object",
    "list_objects_v2",
    "delete_objects",
    "presign_get",
    "presign_put",
    "presign_upload_part",
    "put_object_tagging",
    "delete_object_tagging",
    "get_object_tagging",
    "get_object",
    "create_multipart_upload",
    "complete_multipart_upload",
    "abort_multipart_upload",
    "list_multipart_uploads",
]
type RedisOperation = Literal["ping", "get", "set", "mget", "delete", "set_if_absent", "set_if_value", "delete_if_value", "fixed_window_increment", "zip_admission", "sadd", "sunion", "pipeline"]


@dataclass(slots=True)
class OperationResult:
    outcome: Literal["success", "error", "not_found"] = "success"


@contextmanager
def _measure(operation: S3Operation | RedisOperation, counter: Counter, duration: Histogram) -> Iterator[OperationResult]:
    result = OperationResult()
    started = time.monotonic()
    try:
        yield result
    except BaseException:
        result.outcome = "error"
        raise
    finally:
        elapsed = time.monotonic() - started
        duration.labels(operation).observe(elapsed)
        counter.labels(operation, result.outcome).inc()


def s3_operation(operation: S3Operation) -> AbstractContextManager[OperationResult]:
    return _measure(operation, S3_OPERATIONS, S3_DURATION)


def redis_operation(operation: RedisOperation) -> AbstractContextManager[OperationResult]:
    return _measure(operation, REDIS_OPERATIONS, REDIS_DURATION)
