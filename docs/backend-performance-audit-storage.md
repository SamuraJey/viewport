# Storage and ZIP performance experiment

## Scope and environment

- Python 3.14.6, pytest 9.2, Linux; 18 logical CPUs exposed, affinity `0-17`. CPUs 16/17 were reserved by the SQL experiment, so timing commands pin to CPU 10. CPU topology reports CPU 10 on its own exposed core; guest/container CPU accounting may obscure host-level contention.
- Redis/Valkey was not measured. The local ZIP naming path was measured with synthetic data; no production endpoints or user data were used.

## Finding and change

The historical `make_unique_zip_entry_name` repeatedly scans suffixes from 1 for every collision. The real caller `prepare_download_entries` processes archive entries in order, and project ZIPs can contain the same camera filename from different galleries. The new archive-local `ZipEntryNameAllocator` keeps exact-input next-suffix cursors while checking the shared casefolded used-name set. Exact spelling is intentional: Unicode casefold aliases can truncate to different stems. Unique names take only one casefold/set lookup; `Path` splitting and cursor insertion happen only after a collision.

Numbered names reserve the suffix byte budget before UTF-8 truncation. If an extension leaves no room, the numbered fallback remains bounded and still carries its number. Existing non-truncated stems retain their punctuation; only truncated stems trim trailing spaces/dots as before.

## Reproducible A/B measurements

Historical code was loaded without modifying the checkout:

```sh
git show 3baf1c8:src/viewport/zip_utils.py
git show 3baf1c8:src/viewport/downloads.py
```

The current download and ZIP modules are imported before the historical swap, then the ZIP module is restored in `finally`. The historical sources are loaded into separate namespaces from `git show`. Old/current calls are paired, with returned filename sequences compared before timing. Each workload used 700 `Photo` objects, seven interleaved samples after one warm-up, CPU 10, and identical inputs. The camera workload has exactly ten casefold-unique names in each of 70 galleries; the control has one entry and distinct gallery name per gallery.

| workload | shape | old median | new median | speedup |
|---|---|---:|---:|---:|
| shared sanitized project gallery + camera filenames | 70 galleries × 10 unique names per gallery; 700 entries | 54.924 ms | 36.369 ms | 1.51x |
| distinct gallery control | 700 galleries × 1 unique filename each | 34.885 ms | 31.884 ms | 1.09x |

For both workloads, the old and new returned filename sequences were asserted equal. The first workload is a realistic collision shape; the second confirms no collision-heavy work is being credited to the optimization.

<details>
<summary>Executable project-shaped A/B harness</summary>

Run from the repository root. CPU 10 avoids the CPUs allocated to the SQL experiment. Historical modules are loaded in separate namespaces from `git show`; current module imports are restored before the new caller is imported. A short warm-up is excluded; seven paired/interleaved timings follow. The harness asserts exact archive filename sequence equality before timing.

```sh
taskset -c 10 uv run python - <<'PY'
import statistics, subprocess, sys, time, types, uuid
from viewport.models.gallery import Photo, PhotoUploadStatus
from viewport.schemas.download import DownloadQuality

old_zip_src = subprocess.check_output(['git', 'show', '3baf1c8:src/viewport/zip_utils.py'], text=True)
old_zip = types.ModuleType('old_zip_utils')
exec(compile(old_zip_src, 'old_zip_utils.py', 'exec'), old_zip.__dict__)
old_downloads_src = subprocess.check_output(['git', 'show', '3baf1c8:src/viewport/downloads.py'], text=True)
import viewport.zip_utils as current_zip_module
from viewport.downloads import prepare_download_entries as current
old_downloads = types.ModuleType('old_downloads')
sys.modules['viewport.zip_utils'] = old_zip
try:
    exec(compile(old_downloads_src, 'old_downloads.py', 'exec'), old_downloads.__dict__)
finally:
    sys.modules['viewport.zip_utils'] = current_zip_module
old = old_downloads.prepare_download_entries

def workload(kind, count=700):
    photos, gallery_names, per_gallery_names = [], {}, {}
    for index in range(count):
        gallery_index = index // 10 if kind == 'camera' else index
        gallery_id = uuid.UUID(int=gallery_index + 1)
        gallery_names[gallery_id] = 'Shared Gallery' if kind == 'camera' else f'Gallery {gallery_index:04d}'
        display_name = f'CAM_{index % 10:04d}.jpg' if kind == 'camera' else f'photo-{index:05d}.jpg'
        per_gallery_names.setdefault(gallery_id, set()).add(display_name.casefold())
        photos.append(Photo(id=uuid.UUID(int=index + 1), gallery_id=gallery_id, object_key=f'g/{index}.jpg', thumbnail_object_key=f'g/{index}.jpg', file_size=1, display_name=display_name, status=PhotoUploadStatus.SUCCESSFUL))
    assert all(len(names) == (10 if kind == 'camera' else 1) for names in per_gallery_names.values())
    return photos, gallery_names

def call(function, photos, gallery_names):
    return function(photos, quality=DownloadQuality.ORIGINAL, include_videos=False, block_pending_rotations=False, gallery_names=gallery_names)

for kind in ('camera', 'distinct_gallery'):
    photos, gallery_names = workload(kind)
    old_names = [entry.filename for entry in call(old, photos, gallery_names)]
    new_names = [entry.filename for entry in call(current, photos, gallery_names)]
    assert old_names == new_names, kind
    call(old, photos, gallery_names); call(current, photos, gallery_names)  # warm-up
    old_times, new_times = [], []
    for _ in range(7):
        for function, samples in ((old, old_times), (current, new_times)):
            started = time.perf_counter()
            call(function, photos, gallery_names)
            samples.append(time.perf_counter() - started)
    before, after = statistics.median(old_times), statistics.median(new_times)
    print(kind, len(photos), f'{before*1000:.3f} ms', f'{after*1000:.3f} ms', f'{before/after:.2f}x')
PY
```
</details>

## Checks

Shared ZIP preparation/public route and stream checks:

```sh
taskset -c 10 uv run pytest -q --require-docker \
  tests/test_zip_utils.py tests/test_zip_stream.py tests/test_downloads.py tests/test_public_api.py \
  -k 'zip_entry_name or prepare_download_entries_project_name_collisions or download_all_zip_avoids_case_insensitive_filename_collisions or zip_stream or regression_'
```

Result: **33 passed, 79 deselected** (one existing deprecation warning).

Private gallery route coverage (all quality/video variants plus selected archive ordering):

```sh
taskset -c 10 uv run pytest -q --require-docker tests/test_gallery_api.py \
  -k 'test_zip_contains_requested_assets or test_selected_validates_membership_before_filter_and_preserves_order'
```

Result: **5 passed, 70 deselected** (one existing deprecation warning). The selected parametrized tests cover private all-download assets and selected-download order; they do not benchmark caller performance.

Ruff command:

```sh
taskset -c 10 uv run ruff check src/viewport/zip_utils.py src/viewport/downloads.py \
  tests/test_zip_utils.py tests/test_downloads.py tests/test_public_api.py
```

Result: **All checks passed**.

The isolated pathological control is retained only as an algorithmic stress test. On CPU 10, three-sample medians for the equivalent historical loop versus the allocator were:

| entries | workload | historical | allocator | speedup |
|---:|---|---:|---:|---:|
| 1,000 | unique | 5.769 ms | 0.342 ms | 16.9x |
| 1,000 | duplicate | 411.846 ms | 5.468 ms | 75.3x |
| 2,000 | duplicate | 1,883.423 ms | 12.029 ms | 156.6x |
| 4,000 | duplicate | 6,848.062 ms | 22.391 ms | 305.8x |
| 8,000 | duplicate | 28,533.636 ms | 44.781 ms | 637.2x |

