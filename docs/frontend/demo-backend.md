# Demo backend ownership

The demo environment keeps one in-memory session, persisted under
`viewport-demo-state-v1`. Save and restore happen in one place.
Resetting the demo invalidates older sessions in every tab. Pending uploads
and selection changes in those tabs cannot overwrite the fresh demo.
Reload an older tab to work with the new session.

| Module | Owns |
| --- | --- |
| `src/services/demo/session.ts` | Snapshot shape, restore/migration entry, the single `localStorage` write, active-selection tokens. |
| `src/services/demo/account.ts` | Demo identity: profile, tokens, storage-used total. Profile writes commit through the session callback. |
| `src/services/demo/media.ts` | Photo-level mutations: upload, delete, rename. One `commit()` recalculates derived totals and persists once; cross-entity cover and project totals stay with the catalog state. |
| `src/services/demo/ids.ts` | Stable demo owner id and id/time primitives. |
| `src/services/demoService.ts` | Composition root plus catalog, sharing, selection, and cross-domain operations that must stay atomic (for example rotation updates the gallery cover and project focal points in one save). |

`DemoServiceStore` constructs the owners and passes narrow capability callbacks
(`gallery`, `photoUrl`, `commit`, `notFound`). It never exposes its arrays. New
photo mutations belong in `media.ts`; new persistence formats belong in
`session.ts`. A mutation that must read or change several owners runs in
`demoService.ts` so the transaction still has one save point.