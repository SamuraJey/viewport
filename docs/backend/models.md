# Database Models

The [SQLAlchemy mappings](../../src/viewport/models/) are the source of truth for fields, indexes, and constraints. They inherit from [`Base`](../../src/viewport/models/db.py), a SQLAlchemy `DeclarativeBase`. The [model registry](../../src/viewport/models/__init__.py) lists the mapped entities; [Alembic revisions](../../src/viewport/alembic/versions/) record schema and data changes.

## Delivery model

| Model | Role and invariants |
| --- | --- |
| [`User`](../../src/viewport/models/user.py) | Owns projects and galleries. Email is unique. Storage accounting lives on `storage_quota`, `storage_used`, and `storage_reserved`; see [quota lifecycle](quotas.md). |
| [`Project`](../../src/viewport/models/project.py) | Top-level delivery workspace. Stores owner, shooting date, dashboard `manual_order`, and project appearance. Its gallery relationship is ordered by `project_position`. |
| [`Gallery`](../../src/viewport/models/gallery.py) | Upload and direct sharing unit. Stores owner, `project_id`, `project_position`, `project_visibility`, public sort, and appearance. Active galleries belong to a project in the product; `project_id` is nullable in the schema and its FK uses `ON DELETE SET NULL`. |
| [`Photo`](../../src/viewport/models/gallery.py) | Represents both images and videos; belongs to one gallery. `object_key` is the original, `thumbnail_object_key` is the thumbnail or poster, and video playback and other derivatives have separate keys. `display_name` is case-insensitively unique within a gallery. Upload/processing status is separate from rotation status. |
| [`ShareLink`](../../src/viewport/models/sharelink.py) | Uses its UUID as the public link ID. `scope_type` and the target check constraint require exactly one matching target (`gallery_id` or `project_id`). Lifecycle includes `is_active`, nullable `expires_at`, and an optional `password_hash` that is not exposed by the API. |

`Project.cover_photo_id` and `Gallery.cover_photo_id` are nullable references to `photos.id`; deleting a cover photo clears its reference. Public cover and gallery eligibility depend on share scope and visibility, not just on these FKs. See [projects and galleries](../projects-and-galleries.md#public-visibility-rules).

## Related state

- [Share-link selection](../../src/viewport/models/sharelink_selection.py): one configuration per link and potentially multiple sessions per link. An item is keyed by `(session_id, photo_id)`; sessions store a resume-token hash, not the raw token.
- [Share-link analytics](../../src/viewport/models/sharelink_analytics.py): daily aggregate counts and deduplication records rather than an event row per view. Use the [share-link repository](../../src/viewport/repositories/sharelink_repository.py) to update counters and analytics together.
- [Refresh sessions](../../src/viewport/models/refresh_token_session.py): durable records for single-use refresh-token rotation; see [authentication](auth.md#token-lifecycle).
- [Appearance templates](../../src/viewport/models/appearance_template.py), [account cleanup](../../src/viewport/models/account_cleanup.py), and [admin events](../../src/viewport/models/admin_event.py) persist ancillary state.

## Queries and deletion

Use [repositories](../../src/viewport/repositories/) with `AsyncSession` on the HTTP path. Use `select()` with awaited execution, load required relationships explicitly, and finish read-only transactions promptly. Celery tasks use a separate synchronous session; see [connection lifecycle](../database-connection-lifecycle.md).

Owner gallery and project deletion first sets `is_deleted` and queues gallery cleanup; it is not a hard delete through an ORM relationship. Database hard deletes cascade from a user to owned projects/galleries, from a gallery to its media and direct share links, and from a project to its project-scoped share links. Hard-deleting a project alone clears gallery placement rather than deleting galleries. Use the application deletion flows to arrange object storage cleanup; deleting rows does not remove stored media.
