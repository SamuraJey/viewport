"""Celery application configuration."""

import os

from celery import Celery
from celery.schedules import crontab
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class CelerySettings(BaseSettings):
    broker_url: str = Field(default="redis://localhost:6379/0", alias="CELERY_BROKER_URL")
    result_backend: str = Field(default="redis://localhost:6379/0", alias="CELERY_RESULT_BACKEND")

    model_config = SettingsConfigDict(
        env_file=".env",
        extra="ignore",
    )


def create_celery_app(settings: CelerySettings | None = None) -> Celery:
    """Create and configure a Celery application instance."""

    if settings is None:
        settings = CelerySettings()

    includes = ["viewport.background_tasks", "viewport.rotation_tasks", "viewport.publication_tasks", "viewport.services.upload_dispatch"]
    if os.environ.get("PROMETHEUS_MULTIPROC_DIR"):
        includes.append("viewport.worker_metrics")
    app = Celery("viewport", include=includes)

    app.conf.update(
        broker_url=settings.broker_url,
        result_backend=settings.result_backend,
        task_serializer="json",
        accept_content=["json"],
        result_serializer="json",
        timezone="UTC",
        enable_utc=True,
        task_track_started=True,
        task_time_limit=30 * 60,  # 30 minutes
        task_soft_time_limit=25 * 60,  # 25 minutes
        task_acks_late=True,
        task_reject_on_worker_lost=True,
        broker_pool_limit=None,
        broker_connection_retry_on_startup=True,
        broker_connection_max_retries=10,
        beat_schedule_filename="/tmp/celerybeat-schedule",
        task_default_queue="celery",
        task_routes={
            "create_thumbnails_batch": {"queue": "celery"},
            "create_publication_images_batch": {"queue": "celery"},
            "process_videos_batch": {"queue": "video"},
            "cleanup_video_temp_files": {"queue": "video"},
        },
    )

    if os.environ.get("ENVIRONMENT") == "pytest":
        app.conf.update(
            task_always_eager=True,
            task_eager_propagates=True,
            task_store_eager_result=False,
            result_backend="cache+memory://",
        )

    # Schedule periodic tasks
    app.conf.beat_schedule = {
        "recover-upload-dispatch-every-15-seconds": {
            "task": "recover_upload_dispatch",
            "schedule": 15.0,
            "options": {"expires": 15},
        },
        "cleanup-deleted-accounts-every-minute": {
            "task": "cleanup_deleted_accounts",
            "schedule": crontab(),
        },
        "cleanup-orphaned-uploads-every-hour": {
            "task": "cleanup_orphaned_uploads",
            "schedule": crontab(minute=0),  # Every hour at minute 0
        },
        "reconcile-photo-rotations-every-minute": {
            "task": "reconcile_photo_rotations",
            "schedule": crontab(),
        },
        "cleanup-photo-rotation-versions-every-hour": {
            "task": "cleanup_photo_rotation_versions",
            "schedule": crontab(minute=45),
        },
        "cleanup-video-temp-files-every-hour": {
            "task": "cleanup_video_temp_files",
            "schedule": crontab(minute=15),
        },
        "cleanup-refresh-token-sessions-every-hour": {
            "task": "cleanup_refresh_token_sessions",
            "schedule": crontab(minute=30),
        },
        "reconcile-successful-uploads-every-10-min": {
            "task": "reconcile_successful_uploads",
            "schedule": crontab(minute="*/10"),
        },
        "reconcile-storage-quotas-daily": {
            "task": "reconcile_storage_quotas",
            "schedule": crontab(hour=3, minute=0),  # Daily at 03:00 UTC
        },
    }

    return app


celery_app = create_celery_app()

__all__ = ["celery_app", "create_celery_app", "CelerySettings"]
