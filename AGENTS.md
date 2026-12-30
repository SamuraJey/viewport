# Viewport

Start with the affected code, callers and tests. For local fixes, stop reading once the contract is clear. For changes across boundaries, trace one request end to end, including owner, public and demo paths where applicable. Resolve ambiguous requirements before coding.

Consult only the sections relevant to the risk:

- Domain decisions → `docs/agents/domain.md`. Project shares expose only `listed` galleries. Visibility and proofing → `docs/projects-and-galleries.md`; selection and analytics → `docs/sharelink-detail.md`; dashboard fields, reorder and presence → `docs/dashboard-project-workspace.md`.
- SQL, migrations, fixtures, CI → `docs/agents/backend.md`. HTTP session scope and DB-free streams → `docs/database-connection-lifecycle.md`.
- Accounts, refresh, admin → `docs/backend/auth.md`; throttling → `docs/auth-abuse-protection.md`; protected shares → `docs/sharelink-passwords.md`.
- Quota, workers, video, ZIPs → `docs/agents/media.md`; rotation → `docs/photo-rotation.md`; publication and estimates → `docs/download-quality.md`.
- UI boundaries → `docs/agents/frontend.md`; typed `t()` and Russian copy → `docs/frontend/localization.md`; folders → `docs/photo-upload-ux.md`; large queues and grids → `docs/frontend/gallery-upload-performance.md`; Studio → `docs/frontend/gallery-appearance.md`.
- Tickets → `docs/agents/issue-tracker.md`; triage → `docs/agents/triage-labels.md`; setup and other topics → `docs/README.md`.

Exercise changed behavior through its caller, including a failure or boundary case. Run affected checks (uv backend, npm in `frontend/`); report results and skips. Docker skips require a rerun before claiming full coverage.

Update the relevant guide for changed behavior or conventions. Keep examples free of private deployment details.
