# Projects and Galleries

Viewport is project-first. A **project** is the photographer's top-level delivery workspace. A **gallery** belongs to a project in the product and remains the unit for uploads, media management, public sorting, and direct share links.

## Core model

Projects own delivery metadata, dashboard order, and project appearance. Galleries carry their own settings and placement: `project_id`, `project_position`, and `project_visibility`. The application keeps active galleries in projects; the [database foreign key](backend/models.md) is nullable.

`project_visibility` values:

- `listed` — gallery is visible inside a project share
- `direct_only` — gallery is hidden from project shares and only accessible through its own direct share link

## Share scopes

Each share link has one scope and one target:

- `scope_type = "gallery"` — direct link to one gallery
- `scope_type = "project"` — link to the whole project

Only one target is allowed per share link:

- gallery scope: `gallery_id != null` and `project_id == null`
- project scope: `project_id != null` and `gallery_id == null`

## Public visibility rules

### Gallery share

`GET /s/{share_id}` returns a gallery response with photos.

### Project share

`GET /s/{share_id}` returns a project response with listed galleries only.

The canonical nested public route is:

- `GET /s/{share_id}/galleries/{gallery_id}`

Project shares use gallery routes only; legacy folder-named aliases have been removed. The browser route `/share/{share_id}` opens the first listed gallery in project order. Gallery tabs show names, not preview cards, and retain the project title and appearance as clients switch galleries.

The public project cover first tries the project's explicit cover, provided it is ready media in a listed gallery and can be signed. Otherwise it tries an automatic cover from the first listed gallery. If neither resolves, the project response has no cover; a nested gallery response can fall back to that gallery's own cover. See [Appearance Studio](frontend/gallery-appearance.md).

### Hidden galleries

For `project_visibility = "direct_only"`:

- the gallery is **not shown** in project share responses
- the gallery is **not reachable** through `/s/{project_share_id}/galleries/{gallery_id}`
- the gallery **is reachable** through its own direct gallery share link

### Link lifecycle semantics

Missing or inactive links return `404`; expired links return `410`. An otherwise available password-protected link returns a generic `401` until unlocked. See [Password-protected links](sharelink-passwords.md).

## Owner API

- `POST /projects` creates an empty project; `POST /projects/{project_id}/galleries` adds a gallery explicitly.
- `GET /projects` lists projects; `GET`, `PATCH`, and `DELETE /projects/{project_id}` read, update, or remove a project. See [dashboard ordering](dashboard-project-workspace.md) for `PATCH /projects/reorder`.
- `PATCH /galleries/{gallery_id}` updates a gallery, including its visibility. `PUT /projects/{project_id}/galleries/reorder` takes the complete ordered `gallery_ids` list, including direct-only galleries, and persists it atomically.
- `GET` and `POST /projects/{project_id}/share-links` list and create project links. `PATCH` and `DELETE /projects/{project_id}/share-links/{sharelink_id}` update and remove an individual link. Direct gallery links live under `/galleries/{gallery_id}/share-links`.
- Compatibility: `POST /galleries` can attach a gallery to an existing owned project by `project_id`; if omitted, it creates a one-gallery project. Explicitly setting `project_id` to `null` in a gallery PATCH moves that gallery into a new one-gallery project instead of leaving it unattached.

## Frontend surfaces

- The dashboard lists projects only. The project page manages metadata, gallery visibility and order, and project share links.
- Gallery reorder supports a pointer/keyboard handle and **Move earlier**, **Move later**, and **Make leftmost** menu actions. The grid updates optimistically and restores the previous order if saving fails. The owner sees a warning before hiding, deleting, or reordering galleries when the affected links have in-progress or submitted selections.
- The canonical gallery management page is `/projects/{project_id}/galleries/{gallery_id}`. The legacy `/galleries/{gallery_id}` page redirects when project metadata is available.
- Switching galleries within a project share keeps the public page and scroll position. The previous grid stays visible but non-interactive until the next gallery loads.

### Public gallery sharing and proofing

- The share drawer offers Copy link, Email, SMS, and QR. **Share via device** appears only when `navigator.share` is callable. Success closes the drawer, cancellation is silent, and other failures leave the fallback actions available with an inline status.
- Shared URLs are rebuilt from the route: `/share/{share_id}` for direct gallery links and `/share/{share_id}/galleries/{gallery_id}` for project gallery tabs. They omit query parameters, password state, and favorites resume tokens. Email and SMS carry the same share text and canonical URL as device sharing; SMS encodes the message as `sms:?body=...`.
- The share and readability toolbar becomes visible once no more than 25% of the hero remains visible. Reduced motion disables the transition. The sticky selection bar uses the same threshold; it appears outside Favorites when selection is enabled and a session exists, including at zero selections. **Finish selection** is offered only while `in_progress`.

See [public gallery interaction tests](../frontend/src/__tests__/pages/PublicGalleryPage.test.tsx) for navigation and controls, and [share drawer logic](../frontend/src/hooks/usePublicGalleryShare.ts) for device sharing.

## Selection and favorites

- A selection session belongs to a share link, not a gallery tab. A direct gallery link selects within one gallery; a project link can run one session across all currently listed galleries. Project selection excludes `direct_only` galleries.
- Owner selection detail and exports retain gallery context. The project files CSV includes a `gallery_name` column, and the plain-text Lightroom/Capture One export prefixes each filename with its gallery name. See [selection sessions and client favorites](sharelink-detail.md#selection-sessions).

## Migration history

Revision [`f1a2b3c4d5e6`](../src/viewport/alembic/versions/2026_04_18_f1a2b3c4d5e6_add_projects_and_scope_based_share_links.py) introduced projects and share scopes, preserving existing links as gallery-scoped. Its successor [`8d9e7f6a5b4c`](../src/viewport/alembic/versions/2026_04_19_8d9e7f6a5b4c_backfill_orphan_galleries_into_projects.py) moved each non-deleted standalone gallery into a one-gallery project.

These revisions describe how existing data was converted; follow the [current setup](../README.md#2-start-storage-and-migrate-the-database) to migrate a local database.
