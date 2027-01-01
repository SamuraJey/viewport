"""Celery signals loaded only for workers with a private PROMETHEUS_MULTIPROC_DIR."""

import time
from typing import Any

from celery import Task, signals
from prometheus_client import CollectorRegistry, Counter, Histogram, ProcessCollector, multiprocess, start_http_server

_MEDIA_TASKS = {"create_thumbnails_batch", "create_publication_images_batch", "rotate_photo", "process_videos_batch"}
_TASK_NAMES = _MEDIA_TASKS | {
    "cleanup_deleted_accounts",
    "cleanup_orphaned_uploads",
    "cleanup_photo_rotation_versions",
    "cleanup_refresh_token_sessions",
    "cleanup_video_temp_files",
    "delete_gallery_data",
    "delete_photo_data",
    "delete_photos_batch",
    "notify_selection_submitted",
    "reconcile_photo_rotations",
    "reconcile_storage_quotas",
    "reconcile_successful_uploads",
    "recover_upload_dispatch",
}
_OUTCOMES = {state: state.lower() for state in ("SUCCESS", "FAILURE", "RETRY", "IGNORED", "REJECTED")}
_TASKS = Counter(
    "viewport_celery_tasks_total",
    "Completed Celery task attempts by outcome, including retries.",
    ("task", "outcome"),
)
_TASK_DURATION = Histogram(
    "viewport_celery_task_duration_seconds",
    "Execution time of a Celery task attempt, excluding queue time.",
    ("task",),
    buckets=(0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 15, 30, 60, 120, 300, 600, 1200, 1800, 2500),
)


@signals.worker_ready.connect
def _serve_metrics(**_: Any) -> None:
    # Only the parent listens. The default registry would also emit its local samples.
    # Give the first completed batch a zero baseline for rate() on idle workers.
    for name in _MEDIA_TASKS:
        _TASKS.labels(task=name, outcome="success")
    registry = CollectorRegistry()
    ProcessCollector(registry=registry)
    multiprocess.MultiProcessCollector(registry)
    start_http_server(9808, registry=registry)


@signals.worker_process_shutdown.connect
def _remove_live_gauges(pid: int, **_: Any) -> None:
    multiprocess.mark_process_dead(pid)


@signals.task_prerun.connect
def _start_timer(task: Task, **_: Any) -> None:
    task.request._viewport_started_at = time.monotonic()


@signals.task_postrun.connect
def _record_attempt(task: Task, state: str | None, **_: Any) -> None:
    elapsed = time.monotonic() - task.request._viewport_started_at
    name = task.name if task.name in _TASK_NAMES else "other"
    _TASKS.labels(task=name, outcome=_OUTCOMES.get(state or "", "other")).inc()
    _TASK_DURATION.labels(task=name).observe(elapsed)
