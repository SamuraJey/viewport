# Frontend Project Structure

## Where code belongs

| Owner | Responsibility |
| --- | --- |
| `pages/`, `app/`, `App.tsx` | Compose routes and the application shell. Keep URL state, loading, and route mutations here. |
| `features/<capability>/` and existing feature UI under `components/` | Own a behavior, its policies, and its focused tests. A hook that composes a modal belongs with the modal, not in infrastructure. |
| `shared/`, `components/ui/`, shared `lib/` and `hooks/`, `services/`, `types/`, `stores/` | Provide independently useful UI primitives, service entry points, infrastructure, and contracts. Import leaves directly. |

For example, file identity is an upload policy shared by intake surfaces and the upload hook. It must not depend on the picker or a drop zone. Gallery naming belongs to gallery management, while the card shell used by both galleries and projects is a shared leaf. Public grid geometry belongs to public-gallery even though the appearance editor previews it. A second consumer is not by itself a reason to move a feature detail into `shared/`.

## Dependency rules

Run `npm run check:imports` from `frontend/`. CI checks module edges, not directory widths or export ratios:

- Shared modules cannot import a feature or app module. Features cannot import app modules.
- Across features, depend only on a reviewed public **leaf** in `scripts/imports/ownership.mjs`. Do not add barrels or expose a feature's mutable state.
- Both value and type imports count for ownership, including re-exports and nested import types. Literal dynamic imports and side-effect imports (including imports with only inline `type` specifiers) also participate in cycle detection. Asset loaders and worker entry points count for ownership but do not add a same-context runtime edge.
- `scripts/imports/legacy-imports.txt` records exact historical edges. A new violation fails CI. Removing a violation requires deleting the stale exception in the same change; do not regenerate the list to get a green build.

See `docs/frontend/demo-backend.md` for demo mutation ownership. Keep feature tests next to their owner; keep cross-feature integration tests at the route or service entry point. When moving Node-only tests, update `nodeTestFiles` in `vite.config.ts` so they do not silently switch to jsdom.
