import os
import subprocess
import sys
from textwrap import dedent

import pytest
from prometheus_client import CollectorRegistry, generate_latest, multiprocess


def test_recycled_worker_keeps_totals_but_not_live_gauges_or_private_labels(tmp_path):
    # The client selects its storage backend at import time, before Celery forks.
    script = dedent("""\
        import os
        from multiprocessing import get_context
        from unittest.mock import patch

        from celery import signals
        from prometheus_client import generate_latest
        from viewport.auth_metrics import REFRESH_SESSION_CLEANUP_ROWS
        from viewport.celery_app import celery_app
        from viewport.db_metrics import DB_CONNECTIONS_CHECKED_OUT
        from viewport.video_metrics import report_cleanup_failure, report_processing_error

        celery_app.loader.import_default_modules()
        from viewport import worker_metrics

        with patch.object(worker_metrics, "start_http_server") as serve:
            worker_metrics._serve_metrics()
        registry = serve.call_args.kwargs["registry"]
        assert registry.get_sample_value("process_start_time_seconds") > 0
        assert b"pid=" not in generate_latest(registry)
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


@pytest.mark.parametrize("failure", ["open", "grow", "checkout", "checkin"])
def test_metrics_store_failure_does_not_break_database_or_task_results(tmp_path, failure):
    script = dedent("""\
        import errno
        import os
        import sys
        from multiprocessing import get_context
        from unittest.mock import patch

        from prometheus_client.mmap_dict import MmapedDict
        from sqlalchemy import create_engine
        from viewport.auth_metrics import REFRESH_SESSION_CLEANUP_ROWS
        from viewport.db_metrics import instrument_connection_pool
        from viewport.storage_metrics import redis_operation

        failure = sys.argv[1]
        full = OSError(errno.ENOSPC, "No space left on device")
        engine = create_engine("sqlite://")
        REFRESH_SESSION_CLEANUP_ROWS.inc(2)
        if failure != "grow":
            instrument_connection_pool(engine, pool_name="sync-worker")

        def child():
            if failure == "open":
                patch("os.posix_fallocate", side_effect=full).start()
            if failure == "grow":
                reserve = os.posix_fallocate

                def reserve_header_only(fd, offset, size):
                    if offset:
                        raise full
                    reserve(fd, offset, size)

                patch("os.posix_fallocate", side_effect=reserve_header_only).start()
                instrument_connection_pool(engine, pool_name="sync-worker")
            if failure == "checkout":
                patch.object(MmapedDict, "write_value", side_effect=full).start()
            with engine.connect() as connection:
                assert connection.exec_driver_sql("SELECT 42").scalar() == 42
                if failure == "checkin":
                    patch.object(MmapedDict, "write_value", side_effect=full).start()
            with engine.connect() as connection:
                assert connection.exec_driver_sql("SELECT 43").scalar() == 43
            REFRESH_SESSION_CLEANUP_ROWS.inc(3)
            try:
                with redis_operation("get"):
                    raise LookupError("original task failure")
            except LookupError as exc:
                assert str(exc) == "original task failure"

        worker = get_context("fork").Process(target=child)
        worker.start()
        worker.join()
        assert worker.exitcode == 0
        """)
    subprocess.run([sys.executable, "-c", script, failure], env={**os.environ, "PROMETHEUS_MULTIPROC_DIR": str(tmp_path)}, check=True, timeout=30)

    registry = CollectorRegistry()
    multiprocess.MultiProcessCollector(registry, path=str(tmp_path))
    assert registry.get_sample_value("viewport_auth_refresh_session_cleanup_rows_total") == 2
