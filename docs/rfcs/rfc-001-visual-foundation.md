# RFC 001 — Visual foundation

**Status:** Implemented in part; historical decision from July 2026. The current
source is authoritative for token values and component APIs.

## Decision

Use shared semantic colors and badge styles instead of copying palette colors
into each feature. Give light mode distinct surface levels so cards and controls
read against the page, and replace decorative labels such as “Project delivery
hub” with a plain title and optional useful metadata.

## Current implementation

- [`frontend/src/index.css`](../../frontend/src/index.css) defines RGB palettes
  under `:root` and `html.dark` and maps them through Tailwind `@theme`. Use
  semantic utilities such as `bg-surface`, `bg-surface-1`, `bg-surface-2`,
  `bg-warning/10`, and `text-info-foreground`. Pair meaningful backgrounds and
  foregrounds and check contrast in both themes. Use the class-based dark mode
  configured in [`tailwind.config.js`](../../frontend/tailwind.config.js).
- [`AppBadge`](../../frontend/src/components/ui/AppBadge.tsx) is the shared
  leaf for status badges. It accepts `success`, `warning`, `info`, `danger`,
  `neutral`, and `accent` tones; use `filled` for photo overlays and `subtle`
  for inline statuses such as share links and upload rows. It also accepts an
  icon, `xs` / `sm` sizing, and an accessible label where needed. Migration
  landed for several surfaces, not every badge in the application.
- Use semantic surface borders and standard Tailwind elevation so shadows
  compose with focus rings. Current typography and dashboard examples live in
  [Dashboard UX](../frontend/dashboard-ux.md). This RFC did not change fonts.

## Historical rollout

Semantic warning/info tones, clearer light surfaces, `AppBadge` and its first
migrations, and removal of decorative workspace labels shipped. The accent-mesh
experiment shipped on dashboard metrics but `bg-mesh-accent` no longer exists in
the frontend. Body noise (`bg-noise`) was rejected in visual review because it
looked out of place rather than like paper. RFC 002 (Accessibility), RFC 006
(Photo grid), and RFC 011 (Skeletons and transitions) were downstream proposals;
see the current [public photo grid](../photo-grid-system.md) for grid guidance.
