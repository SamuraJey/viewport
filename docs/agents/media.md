# Media changes

## Intake and accounting

`Photo` represents images and videos. `object_key` retains the uploaded source; only source bytes count against quota. `thumbnail_object_key` holds the thumbnail or video poster, `playback_object_key` the transcoded MP4.

- Commit reservations and pending rows together at `/batch-presigned`. Images use a single PUT then `/batch-confirm` with the `upload-status: confirmed` storage tag. Videos use multipart PUTs (four concurrent parts, 120 seconds per attempt, bounded retries), collected ETags at `/multipart/complete`, or `/multipart/abort`. [Intake, supported formats and retry UX](../photo-upload-ux.md).
- Confirmation finalizes reserved bytes and moves `PENDING` → `PROCESSING`. Dispatch `create_thumbnails_batch` or `process_videos_batch`. Publish `SUCCESSFUL` only for the current attempt; permanent failures mark `FAILED`, release quota and clean invalid or partial objects. See [accounting](../backend/quotas.md).
- Admin retry: write `processing_attempt`, `retry_dispatch_at` and any charge atomically. Pass the attempt UUID through workers; check it before publication, cleanup or quota mutations. Scheduled repair republishes unacknowledged attempts without charging again.
- Hourly cleanup removes expired uploads and resumes interrupted photo deletions. Cleanup claims the photo before storage I/O; release quota only after the objects are gone. A failed multipart abort retains that upload for retry without blocking the other expired uploads. The video queue clears files older than two hours under `/tmp/video_processing`.
- Deleting a gallery or project immediately hides all affected galleries and queues their prefixes in the same transaction. The API requests cleanup after responding; the minute account cleanup job also picks up missed requests. The first successful purge aborts multipart uploads, deletes objects and releases used and reserved bytes when removing the rows. A second sweep 24 hours later catches late signed PUTs and media writes, even after account deletion.
- Before reopening gallery and project deletion routes, drain and replace old cleanup workers. Older versions of `cleanup_deleted_accounts` can purge objects but cannot finalize gallery rows or release their quota.

## Thumbnail worker memory

Stream S3 originals to an anonymous `TemporaryFile`; pass `/proc/self/fd/<fd>` to `create_thumbnail_from_path` while the file is open. Keep full-original bytes, `Body.read()`, `BytesIO` and Pillow raster transforms out of the photo path. Reserve the byte-based `create_thumbnail` wrapper for video posters.

Keep libvips cache disabled, `VIPS_CONCURRENCY=1`, `MALLOC_ARENA_MAX=1`, `MALLOC_TRIM_THRESHOLD_=131072`. Photo microbatch size is 10; the main worker uses four prefork children, prefetch 1, 50 tasks per child and a 160000 KiB RSS limit per child. Coordinate changes with `docker-compose.yml` and `scripts/benchmark_thumbnail_memory.py`.

## Delivery and storage

- For full-resolution images in listings, single downloads and ZIPs, use `get_photo_delivery_key()` from `photo_rotation.py`: the published rotation if present, otherwise the source. During [rotation](../photo-rotation.md), keep the last published image public and block affected private downloads until ready.
- `prepare_download_entries()` uses `object_key` for videos and `publication_object_key` for [publication-quality images](../download-quality.md).
- Generate presigned downloads on demand, not at upload. Use `PresignedUrlCacheService` over `RedisService`; retain signing namespace, disposition, ten-minute expiry buffer, object-key invalidation and direct presigning on Redis outage. See [credential rotation](../s3-credentials.md).
- Browser-managed single files: private form POST `/galleries/{gallery_id}/photos/{photo_id}/download` with `access_token`; public GET/HEAD `/s/{share_id}/photos/{photo_id}/download`. Redirect to attachment URLs instead of fetching S3 in JS. Reuse `zip_utils.py` filename sanitization, fallback and deduplication on both sides. Use `DownloadOptionsDialog` for images and ZIPs; match estimate scope, keep videos original and never substitute originals for missing publication JPEGs.
