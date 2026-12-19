# Release builds

Push a new Docker-compatible Git tag to trigger a build. A GitHub Release
is optional. Use at most 128 characters and no slashes. `latest`,
`release-<digits>` and full lowercase commit hashes are reserved.
Use a new version rather than moving an existing tag.

The build verifies that the tag resolves to the expected commit. It builds
the `runtime` targets from `Dockerfile.backend` and `Dockerfile.frontend`.
Both Celery workers use the backend image. Tests run separately.

Failed builds are retried automatically up to twice. You can also restart
a failed build without creating another tag. Cancellation stops automatic
retries.

## npm registry fallback

Configure the primary registry with
`NPM_REGISTRY` and the ordered, space-separated alternatives with
`NPM_FALLBACK_REGISTRIES`. Set the latter to an empty string to disable fallback.
Only HTTPS registry URLs are accepted.

Each complete `npm ci` attempt has a `NPM_INSTALL_TIMEOUT` budget (180 seconds by
default), followed by at most 10 seconds before forced termination. Individual
HTTP requests have a 20-second timeout and one retry after one second. With the
default two registries, installation takes at most about 6 minutes 20 seconds
before failing if neither works. This budget includes dependency lifecycle scripts;
increase it for unusually slow cold installs. Registry failures and transitions
are printed in the build log. Every registry failing still fails the build.

For compatibility with existing release tags, `ci/build.sh` uses
`ci/prepare-frontend.awk` to inject the current `ci/npm-ci.sh` installer from
`main` into a temporary frontend Dockerfile. Both legacy `RUN npm ci` and
`RUN --mount=... npm ci` instructions retain their original install flags and
error handling. The release checkout and lockfile remain unchanged. The
temporary Dockerfile is removed on exit; no second Dockerfile is maintained.

Current frontend builds cache npm downloads in `/root/.npm`; fallback attempts
reuse successful downloads via `--prefer-offline`. Host `node_modules` is
excluded from the build context. npm replaces default npmjs tarball URLs with
the registry for the current attempt and retains lockfile integrity checks.
Lockfiles committed with third-party tarball URLs require separate review;
the installer does not rewrite arbitrary package hosts.

## Registry and image tags

Both `viewport/backend` and `viewport/frontend` receive the Git tag, full SHA
and `release-<ID>` tags. The ID is the GitHub Release ID if published at queue
time, otherwise a deterministic numeric alias derived from tag and SHA. A
later Release does not trigger another build. No `latest` tag is published.
Deploy only after **both** images succeed: a failed frontend build can leave
a published backend image.

## Frontend static server

The frontend runtime uses the official `nginx:1.31.8-alpine-slim` image, pinned
by its multi-platform digest in `Dockerfile.frontend`. It upgrades the previous
1.31.4 mainline release while removing optional image-filter, GeoIP, XSLT, njs
and ACME packages. The server only serves Vite assets and falls back to
`index.html` for SPA routes; no optional nginx modules are required.

Local amd64 verification passed Docker build, `nginx -t`, HTTP index and nested
SPA route checks, and JavaScript asset delivery with the correct MIME type.
Using `docker image inspect --format '{{.Size}}'` on the same Docker installation,
the complete frontend image shrank from 98,438,693 to 25,361,038 bytes (74.2%).
