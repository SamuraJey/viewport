# Frontend changes

## Ownership and API

- In `frontend/src/`, lazy routes orchestrate focused components. Capabilities own policies and compositions in `features/`; shared infrastructure stays independent. Import types from `types/`. See [import boundaries](../frontend/structure.md).
- Reuse `usePagination` (depend on specific fields, not its object), `useSelection`, `useModal` and `useErrorHandler`. Keep unsaved names in `GalleryNameEditor` and search drafts/debounce in `DashboardProjectToolbar`. `DeferredLenis` manages its controller without wrapping or remounting routes.
- Put requests in `services/*Service.ts` via `lib/api.ts`. Owner auth uses `authStore` and refresh. Public requests use credentialed `publicApi` without owner auth or refresh; [unlock passwords](../sharelink-passwords.md) stay out of storage, URLs and analytics. Branch via `isDemoModeEnabled()` and preserve [demo snapshots and atomic mutations](../frontend/demo-backend.md).

## UI and navigation

- Use semantic Tailwind utilities from `index.css`, `themeStore` and class-based `dark:`. Check both themes. PT Sans for body, Oswald for branding/display; natural title casing. Use surface borders and utility shadows; preserve focus rings.
- Import and mock leaf `components/ui/` modules. Use `AppDialog` for confirmations, `AppDrawer` for contextual editors (`nested` from another drawer), `AppTabs`, `AppSwitch`, `AppPopover` and otherwise native selects/checkboxes. [Phone overlays, keyboard, focus, dock and sticky controls](../mobile-owner-ux.md).
- Initial loading: page-local `Skeleton` composition with one labeled live status per area. Keep loaded content during refresh and local work. Gallery delays reveal 220 ms; public gallery has no fullscreen skeleton. `RouteTransition` is pathname-keyed inside stable layout, enter-only opacity, immediate for reduced motion.
- Dashboard and gallery search/sort synchronize to URL and reset page to 1. Debounce private gallery search. [Dashboard toolbar](../frontend/dashboard-ux.md), [studio rail, list view and project overview](../frontend/studio-workspace.md), [shared collection cards](../frontend/collection-cards.md). Dashboard opens projects even for one gallery. Gallery reorder saves the **complete** project order, with pointer/keyboard handle, menu fallback, proofing confirmation and optimistic rollback.
- Owner gallery: photo-first, page-wide drop, split picker, review mounted across tabs. [Upload intake](../photo-upload-ux.md), [grid caching](../frontend/gallery-upload-performance.md), [rotation controls](../photo-rotation.md). Keep owner grids separate from `usePublicGalleryGrid`.
- Public page and Studio preview share `PublicGalleryPresentation` and `usePublicGalleryGrid`. Measure in the owning document via callback ref. Keep geometry in `features/public-gallery/publicPhotoGridLayout.ts`, uniform images uncropped (`contain`), scoped `pg-theme-light`/`pg-theme-dark`. Use explicit cover then first publicly sorted photo, otherwise placeholder. [Appearance](../frontend/gallery-appearance.md).
- Public project tabs show listed gallery names, first active, no visitor sort controls. Keep canonical routes in `PublicGalleryPage`, Web Share in `usePublicGalleryShare`, hero-gated selection bar for both scopes and lightbox position against server total for images and videos. [Share-link detail and lazy selection](../sharelink-detail.md).

## Checks

From `frontend/`: `npm run test:run -- <affected files>` ([Vitest projects](../frontend-testing.md)), `npm run lint` (`lint:fix` for autofixes). For imports run `npm run check:imports`; for translations run `npm run check:localization`, lint and `VITE_API_URL=https://example.org npm run build` for types. Keep nginx `alpine-slim` pinned by version and multi-platform digest; static SPA fallback only.
