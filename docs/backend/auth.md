# Authentication and authorization

Viewport uses short-lived JWT access tokens plus rotating, durable refresh-token sessions. Passwords are hashed with bcrypt, and both token types carry an HMAC fingerprint of the user's current password hash.

## Token lifecycle

- Access tokens default to 30 minutes and are sent as `Authorization: Bearer <access_token>`.
- Refresh tokens default to 7,200 minutes (five days) and are submitted in the JSON body of `POST /auth/refresh` as `refresh_token`.
- Login creates a refresh family and persists only the SHA-256 hash of the refresh token's high-entropy `jti`. Raw refresh tokens are never stored.
- Refresh is single-use rotation: consuming a parent and creating its child are committed atomically while the user row is locked.
- Reusing a known used or revoked refresh token is treated as replay. The request returns `401` and every still-active session in that token family is revoked. JWTs already past `exp` are rejected as expired before a database rotation is attempted.
- A refresh JWT is accepted only when its hashed `jti` has a matching durable session. The refresh-session migration is therefore a hard cutover: refresh JWTs issued before the migration require the user to log in again.

Access tokens remain otherwise stateless, but their password fingerprint is checked against the current user row on every authenticated request. Refresh tokens receive the same fingerprint check during rotation.

## Password changes

`PUT /me/password` locks the user row, revokes all of that user's refresh sessions, and updates the bcrypt password hash in one database transaction. The changed hash also makes all previously issued access and refresh JWT fingerprints fail immediately. A failed transaction leaves both the password and session state unchanged.

## Refresh-session retention

Celery Beat runs `cleanup_refresh_token_sessions` hourly at minute 30. The task deletes in batches of 1,000 and keeps refresh-session audit state for seven days after expiry or revocation. It stores hashes and lifecycle timestamps only, never raw tokens.

The API process exposes rate-limit decisions, successful refresh rotations, refresh rejects, and replay-family revocations through `/metrics`. Cleanup rows and duration are included in the Celery task result and worker log; the task also records worker-local Prometheus samples for deployments that collect Celery worker registries. See `src/viewport/auth_metrics.py` for metric names and labels.

## Password handling

- User passwords must be at least eight characters and at most 72 UTF-8 bytes, matching bcrypt's safe input limit.
- Password hashing and verification run outside the async event loop.
- Login responses intentionally do not distinguish an unknown email from an incorrect password.

## Endpoints

- `POST /auth/register` accepts the configured shared invite code and returns `204 No Content` for both new and existing accounts. An existing account keeps its password.
- `POST /auth/login` returns the user summary, an access token, and the root refresh token.
- `POST /auth/refresh` atomically rotates the supplied refresh token and returns a new access/refresh pair.
- `GET /me` resolves the bearer access token and its current password fingerprint.
- `PUT /me/password` changes the password and revokes all existing authentication sessions.
- `POST /me/delete` requires a bearer token, the account email and current password. It shares the login rate limit and returns `204` on success.

Expirations and signing are configured by `JWT_SECRET_KEY`, `JWT_ALGORITHM`, `ACCESS_TOKEN_EXPIRE_MINUTES`, and `REFRESH_TOKEN_EXPIRE_MINUTES`. Use a strong, unique production secret and rotate it only with an intentional global re-login event.

## Registration invites

Set `INVITE_CODE` to enable registration with a shared code. Registration is
disabled when the setting is absent, empty, or contains only whitespace.
The server applies independent limits per client IP and email.

## SQLAdmin sessions

Configure `ADMIN_JWT_SECRET_KEY` with a random value of at least 32 characters
that differs from `JWT_SECRET_KEY`. Admin sessions signed with the
previous user-token key require a fresh admin login when this change rolls out.

Keep `/admin/` on the private backend listener (LAN or WireGuard). Do not expose
it through the public API proxy. The console defaults to English. Select **Русский** or **English** on the sign-in
page or next to the theme setting in the navigation menu. The browser remembers
the choice for one year in an admin-only cookie, including after sign-out.
The console uses SQLAdmin sessions and
checks the admin role on every request. Apply the database migrations before
starting the backend or workers. Set `ADMIN_GRAFANA_URL` to an optional private
HTTP(S) dashboard URL to show a Grafana shortcut.

- Start with an email, project title, share URL or ID. **Users** sorts
  by quota usage including reservations. Open **Quota** to set a GiB/TiB limit
  or add space. A limit cannot be reduced below used plus reserved bytes.
- **Check quota usage** compares counters against original files, including
  direct-only galleries. Processing and ready originals count as used; pending
  ones count as reserved. Reconciliation is separate from preview, rejects
  changed figures, and waits for gallery deletion to finish.
  Upload preparation reserves space in the same transaction that creates the
  pending files, so a quota check cannot discard an in-flight reservation.
- Sessions can be revoked without exposing tokens. Existing access tokens
  remain valid until expiry. Another admin must change your own role.
  Extend a time-limited link from its expiry or from now if expired. Disabling
  a link does not delete the underlying files.
- **Diagnostics** flags failures and uploads or processing older than 30 minutes.
  Check the queue before retrying: processing can be retried after an hour.
  Selected worker failures and failed rotations allow a retry with a verifiable
  original. Rejected or removed sources need a fresh upload. If the queue
  does not acknowledge a processing retry, the scheduled repair job checks
  for unsent requests every ten minutes after a five-minute grace period.
  It resends the same attempt without charging again. Late results from older
  attempts do not replace the retry. Failed thumbnail repairs appear in
  **Activity log** without taking the published file offline. Worker failures remain there
  for 30 days even after cleanup; confirmed administrative operations have
  separate persistent audit entries. There is no generic database editor or bulk action.

## Deleting an account

In **Profile**, choose **Delete account**, review what will be lost, then
confirm your email and current password. In the private console, open **Users**,
choose one user and confirm deletion with that user's email. Administrators
cannot delete themselves through the console. The administrative audit entry
is retained without the email or password.

Deletion is irreversible. Sessions and public links stop working immediately.
Projects, galleries, media records, selections, analytics and appearance templates
are removed in the same transaction as the account. Downloaded copies are unaffected.

Run the migration, Celery Beat and a worker. Every minute the worker picks up
queued galleries, including previously hidden or deleted galleries, aborts
multipart uploads and removes all originals and derivatives. Storage credentials
must allow listing multipart uploads and aborting them, alongside listing and
deleting objects. Failed work becomes eligible again after five minutes.
Existing signed URLs can still work until the object is removed or the URL expires.
A second sweep after 24 hours removes late uploads and processing results.

## Authorization boundaries

Protected routes resolve the bearer token through `get_current_user()` and use a function-scoped `AsyncSession`. Resource repositories must still enforce owner IDs; a valid JWT does not authorize access to another user's projects, galleries, photos, or share-link management.

Public `/s/{share_id}` routes do not require an owner bearer token. They authorize against share-link lifecycle, scope, and the shared password gate, preserving non-disclosing `404`, expired `410`, and password-challenge `401` responses. Production traffic must use HTTPS, and credentialed CORS origins must remain explicit.

## Abuse protection and proxy trust

User login, SQLAdmin login, and share-password verification are protected before bcrypt work begins. The complete budget, Redis fallback, trusted-proxy, and deployment contract is documented in [Authentication abuse protection](../auth-abuse-protection.md).
