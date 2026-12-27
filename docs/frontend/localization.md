# Frontend localization

Viewport supports English and Russian. Visitors can switch language on the landing, sign-in, registration, and public delivery pages. In the owner workspace, the control is in **Profile**. It reloads the current page so that labels initialized at module load also switch languages. Save changes before switching; the profile control is disabled while profile or password changes are pending.

The site uses the saved preference on this browser, then the first supported browser language (regardless of region), then English. If storage is blocked, a language change is carried in the current URL instead. English is the source language and does not fetch the Russian catalog. The active language also sets the document language, including in the gallery preview.

## Adding interface copy

- Import `t` and, for formatters, `locale` from `frontend/src/i18n` using a relative import. Use an explicit English source string such as `t('Save')` or `t('Rename {filename}', { filename })`.
- Put the Russian translation under the matching domain in `frontend/src/i18n/ru/`. A source key belongs in exactly one catalog. Reuse it for the same meaning; use a different source phrase when the context needs a different translation.
- Keep complete user-facing phrases in `t()` calls, including copy split across JSX elements; interpolate changing values instead of leaving English fragments in markup. Give placeholders descriptive names. Count-dependent translations use object values with an `other` fallback and CLDR category keys such as `one`, `few`, and `many`. Pass `count` as a number. English falls back to the source phrase, so use count-neutral wording or distinct singular and plural English calls when English grammar changes.
- Use `Intl` with `locale` for dates, numbers, and relative time. Keep API date serialization, routes, identifiers, filename extensions, and stored project, gallery, and client text unchanged.
- Translate known API messages only when displaying them. Keep status and raw detail available for program logic. Unrecognized server details and missing translations fall back to their original text.
- To add a language, create its catalog module and add its BCP 47 tag, native option label, and catalog loader to `languages` in `frontend/src/i18n/index.ts`.
