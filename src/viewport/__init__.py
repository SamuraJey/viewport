"""Viewport package root."""

import os

if os.environ.get("PROMETHEUS_MULTIPROC_DIR"):
    # Install before any unlabelled metric opens its shard at import time.
    from viewport.worker_metric_store import install as _install_worker_metric_store

    _install_worker_metric_store()
