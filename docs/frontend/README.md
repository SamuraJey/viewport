# Frontend guide

Start with [local development](../../README.md#local-development). The supported
Node version, dependencies and commands live in [package.json](../../frontend/package.json);
the dev API proxy and test projects live in [vite.config.ts](../../frontend/vite.config.ts).

## Implementation guides

| When changing… | Read |
| --- | --- |
| Module ownership, imports or route composition | [Frontend structure](./structure.md) |
| User-facing copy, locale subscriptions or API error messages | [Localization](./localization.md) |
| Demo service behavior or persistence | [Demo backend](./demo-backend.md) |
| Dialogs, drawers, popovers, tabs or switches | [UI primitives](./headless-ui-primitives.md) and [drawer modals](./drawer-modals.md) |
| Semantic colors, badge variants or elevation | [Visual foundation](../rfcs/rfc-001-visual-foundation.md) |
| Global shortcuts or searchable commands | [Command palette](./command-palette.md) |
| Action feedback or validation messages | [Toast notifications](./toast-notifications.md) |
| Test selection, environments or UI mocks | [Frontend testing](../frontend-testing.md) |

## Product surfaces

| When changing… | Read |
| --- | --- |
| Dashboard search, sort or loading | [Dashboard UX](./dashboard-ux.md) |
| Owner navigation, project overview or archive view | [Studio workspace](./studio-workspace.md) |
| Owner project or gallery cards | [Collection cards](./collection-cards.md) |
| Mobile navigation, gallery controls or overlays | [Mobile owner UX](../mobile-owner-ux.md) |
| Gallery cover, presentation settings or preview | [Gallery appearance](./gallery-appearance.md) and [public photo grid](../photo-grid-system.md) |
| File/folder intake, queue, progress or retry | [Photo upload UX](../photo-upload-ux.md) |
| Image compression or large gallery/upload queues | [Client-side resize](./client-side-image-resize.md) and [rendering performance](./gallery-upload-performance.md) |
