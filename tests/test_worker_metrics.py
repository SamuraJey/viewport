import os
import subprocess
import sys
from textwrap import dedent

from prometheus_client import CollectorRegistry, generate_latest, multiprocess


def test_recycled_worker_keeps_totals_but_not_live_gauges_or_private_labels(tmp_path):
    # The client selects its storage backend at import time, before Celery forks.
    script = dedent("""\
        import os
        from multiprocessing import get_context

        from celery import signals
        from viewport.auth_metrics import REFRESH_SESSION_CLEANUP_ROWS
        from viewport.celery_app import celery_app
        from viewport.db_metrics import DB_CONNECTIONS_CHECKED_OUT
        from viewport.video_metrics import report_cleanup_failure, report_processing_error

        celery_app.loader.import_default_modules()
        checked_out = DB_CONNECTIONS_CHECKED_OUT.labels(pool="sync-worker")

        def attempt(task, state):
            signals.task_prerun.send(sender=task, task=task, task_id="private-id")
            signals.task_postrun.send(sender=task, task=task, task_id="private-id", state=state)

        @celery_app.task(name="private-task")
        def private_task():
            pass

        def child():
            checked_out.inc()
            REFRESH_SESSION_CLEANUP_ROWS.inc(3)
            attempt(celery_app.tasks["process_videos_batch"], "RETRY")
            attempt(celery_app.tasks["private-task"], "private-state")
            report_processing_error("transcode_failed", "private-directory/private-file.MOV")
            report_processing_error("private-reason", "private-file.private-extension")
            report_cleanup_failure("private-type")
            signals.worker_process_shutdown.send(sender=None, pid=os.getpid(), exitcode=0)

        checked_out.inc()
        REFRESH_SESSION_CLEANUP_ROWS.inc(2)
        worker = get_context("fork").Process(target=child)
        worker.start()
        worker.join()
        assert worker.exitcode == 0
        """)
    subprocess.run([sys.executable, "-c", script], env={**os.environ, "PROMETHEUS_MULTIPROC_DIR": str(tmp_path)}, check=True, timeout=30)

    registry = CollectorRegistry()
    multiprocess.MultiProcessCollector(registry, path=str(tmp_path))
    sample = registry.get_sample_value
    assert sample("viewport_db_connections_checked_out", {"pool": "sync-worker"}) == 1
    assert sample("viewport_auth_refresh_session_cleanup_rows_total") == 5
    assert sample("viewport_celery_tasks_total", {"task": "process_videos_batch", "outcome": "retry"}) == 1
    assert sample("viewport_celery_task_duration_seconds_count", {"task": "process_videos_batch"}) == 1
    assert sample("viewport_celery_tasks_total", {"task": "other", "outcome": "other"}) == 1
    assert sample("viewport_video_processing_errors_total", {"reason": "transcode_failed", "format": "mov"}) == 1
    assert sample("viewport_video_processing_errors_total", {"reason": "unknown", "format": "unknown"}) == 1
    assert sample("viewport_video_cleanup_failures_total", {"media_type": "unknown"}) == 1
    output = generate_latest(registry)
    assert b"private-" not in output
    assert b"pid=" not in output
