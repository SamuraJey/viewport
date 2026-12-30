# Viewport documentation

Start with the [product overview](../README.md), [architecture](ARCHITECTURE.md) or [local setup and commands](development/README.md). For an API payload, check the running FastAPI `/docs` and [route guide](api/README.md); for deployment, use the [deployment guide](deployment/README.md) and [release builds](deployment/release-builds.md).

## Product behavior

| Change | Guides |
| --- | --- |
| Project, gallery, visibility, proofing | [Scope and permissions](projects-and-galleries.md) · [Sorting](gallery-sorting-controls.md) · [Dashboard API, ordering and presence](dashboard-project-workspace.md) |
| Public links | [Passwords and cookies](sharelink-passwords.md) · [Analytics and selection](sharelink-detail.md) · [Appearance Studio](frontend/gallery-appearance.md) |
| Upload | [Queue, folders and retries](photo-upload-ux.md) · [Client resize](frontend/client-side-image-resize.md) · [Quota accounting](backend/quotas.md) · [Media workers](agents/media.md) |
| Delivery | [Rotation](photo-rotation.md) · [Download quality, estimates and publication](download-quality.md) · [Storage credentials](s3-credentials.md) |
| Accounts | [Auth, administration and deletion](backend/auth.md) · [Rate limits and trusted proxies](auth-abuse-protection.md) |

## Engineering

- [Backend](backend/README.md): [layer boundaries](backend/structure.md), [models](backend/models.md), [DB lifecycle](database-connection-lifecycle.md), [migrations and fixtures](agents/backend.md), [CI](backend-ci.md), [image constraints](backend-image-size.md), [observability](local-observability.md).
- [Frontend](frontend/README.md): [module boundaries](frontend/structure.md), [localization](frontend/localization.md), [demo backend](frontend/demo-backend.md), [rendering performance](frontend/gallery-upload-performance.md), [tests](frontend-testing.md).
- Workspace: [studio](frontend/studio-workspace.md), [dashboard](frontend/dashboard-ux.md), [cards](frontend/collection-cards.md), [mobile](mobile-owner-ux.md), [command palette](frontend/command-palette.md), [overlays](frontend/drawer-modals.md), [notifications](frontend/toast-notifications.md).
- Agent workflow: [task routing](../AGENTS.md), [domain language](agents/domain.md), [tickets](agents/issue-tracker.md), [triage](agents/triage-labels.md).

Files under `plans/` and `rfcs/`, incident reports and initial task lists describe proposals or earlier versions. Use the guides above and current source for shipped behavior.
