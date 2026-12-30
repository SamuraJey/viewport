# Command palette (Cmd/Ctrl+K)

The protected app loads the [cmdk](https://cmdk.paco.me/) palette eagerly from
`ProtectedLayout` in [`App.tsx`](../../frontend/src/App.tsx) so opening it does
not wait for a route chunk. The header trigger is visible from `md`; its **Quick
search** label and platform shortcut hint appear from `lg`.

## Keyboard behavior

[`useKeyboardShortcuts`](../../frontend/src/hooks/useKeyboardShortcuts.ts) owns
the palette and keyboard-shortcuts dialog state. `Cmd/Ctrl+K` toggles the
palette before typing and modal guards and closes the shortcuts overlay if
open. Escape is handled in palette-first order. With neither overlay active,
`?` opens the shortcuts dialog and `g d` / `g s` navigate to Dashboard and Share
Links unless an editable control or a modal is active. The `n`, `u`, and `/`
branches require page callbacks; the protected layout does not supply them.
An item’s displayed shortcut does not register a key binding.
The shortcuts dialog lists the platform-specific palette shortcut first.

## Commands and results

- Add static commands to [`CommandRegistry.ts`](../../frontend/src/components/command/CommandRegistry.ts).
  The registry takes performer callbacks; the palette supplies the live
  navigation, theme, search, shortcuts and sign-out handlers. Use a stable ID,
  a lazily translated label, and search keywords. The optional `when` predicate
  gates rendering in the static groups. cmdk fuzzy-filters item IDs, labels,
  and keywords. `CommandItem` re-registers the localized label on locale
  changes because cmdk caches keywords by item value.
- [`useCommandItems`](../../frontend/src/features/commands/useCommandItems.ts)
  fetches five newest projects (by creation date) and five active owner share
  links in parallel, only while the palette is open. Successful results remain
  usable when the other request fails. On close it clears results and ignores
  late responses. Demo behavior is handled by the existing services.
- Selecting any item records its ID in `localStorage['viewport-cmd-history']`
  (five distinct IDs, most recent first). With an empty search, **Recent**
  resolves these IDs against the current registry and fetched results. An
  unavailable dynamic result is omitted rather than fetched separately. Recent
  copies use a distinct cmdk value while retaining the underlying command ID.
- **Create new project** writes `create-project` to
  `sessionStorage['viewport:pending-action']` before navigating to `/dashboard`.
  The destination owns the modal. [`usePendingAction`](../../frontend/src/features/commands/usePendingAction.ts)
  consumes the action once per router location key, including same-path
  navigation; a mount-only effect would miss that case.

Use [`AppDialog`](./headless-ui-primitives.md) for focus management and semantic
tokens for both themes. Style active items through cmdk’s `data-selected` state.

## Verification

Run the matching files with `npm run test:run -- <file filters>` from `frontend/`:
`CommandPalette.test.tsx`, `useKeyboardShortcuts.test.tsx`,
`useCommandItems.test.tsx`, `commandHistory.test.ts`, `commandActions.test.ts`,
and `usePendingAction.test.tsx`. Dispatch keyboard events from the focused
control when testing typing guards. `setupTests.ts` supplies `scrollIntoView`
for cmdk in jsdom.
