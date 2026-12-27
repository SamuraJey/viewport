# Frontend localization

Viewport supports English and Russian. Visitors can switch language on the landing, sign-in, registration, and public delivery pages. In the owner workspace, the control is in **Profile**. Switching loads the selected catalog and updates the current page live; it does not reload or navigate through a URL parameter.

The initial language uses the saved browser preference, then the first supported browser language (regardless of region), then English. English has no translation catalog. After startup, the chosen language is held in memory and saved to local storage when available; if storage is blocked, the live choice still works until the document closes. The active language also updates the document language, including in the gallery preview.

## Adding interface copy

- Import `t` from `frontend/src/i18n` using a relative import. It is typed against the Russian catalog keys; named placeholders require matching named values, for example `t('Rename {filename}', { filename })`.
- Put the Russian translation under the matching domain in `frontend/src/i18n/ru/`. A source key belongs in exactly one catalog. Reuse it for the same meaning; use a different source phrase when the context needs a different translation.
- Keep complete user-facing phrases in `t()` calls, including copy split across JSX elements; interpolate changing values instead of leaving English fragments in markup. Count-dependent entries use plural objects with CLDR categories and an `other` fallback, and their source keys must include `{count}`. English has no catalog, so use count-neutral wording or distinct singular and plural English keys when English grammar changes.
- Use `useLocale()` in independent React render roots and memoized components whose output depends on the active locale. Include the locale from that hook in `useMemo` and `useCallback` dependency arrays. Avoid module-scope snapshots of locale-dependent labels or formatting; use `useTranslation()` when a component needs the typed translator and live locale subscription.
- Format dates and numbers with `Intl` using the active locale from `useLocale()`. Keep API date serialization, routes, identifiers, filename extensions, and stored project, gallery, and client text unchanged.
- Normalize API failures once with `handleApiError` or `apiErrorFeedback`, retaining status, raw detail, and any readable retry interval. Store the failure and its fallback key, not the rendered string. Format it with `localizeApiError` or `localizeError` at render time so switching languages updates existing alerts without retrying the request. Known details use their catalog translation; unknown details remain unchanged in English, while other languages show the localized fallback. Rate limits show localized wait-and-retry instructions, with the server's minimum wait when available. Keep the original failure when passing it to another component; don't wrap translated copy in a new `Error`.
- To add a language, create its catalog module and add its BCP 47 tag, native option label, and async catalog loader to `languages` in `frontend/src/i18n/index.ts`.

## CI validation

Run `cd frontend && npm run check:localization` to run deterministic checker edge tests and validate application source. CI derives catalogs and locale tags from the registered `languages` array, checks literal `t()` keys and `translateKnownMessage(message, fallbackKey)` fallback keys against every loaded catalog, and checks catalog completeness against the first registered translated catalog (including API-message keys not directly called in the frontend).

The checker follows each async loader and static catalog barrel imports, and reports duplicate keys, missing entries, translated placeholder mismatches, and invalid plural categories. It also rejects likely user-facing JSX text and literal `title`, `placeholder`, `alt`, and ARIA label/description attributes; short technical tokens, units, and brand names are allowed by content-based exceptions rather than file-specific allowlists.
