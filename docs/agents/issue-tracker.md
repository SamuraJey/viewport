# Issue tracker: Local Markdown

Issues and specs live under `.scratch/`, one directory per feature.

## Publish and fetch

- Publish a spec to `.scratch/<feature-slug>/spec.md`.
- Publish each implementation ticket as `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, starting at `01`. Create directories as needed.
- Fetch a ticket by its file path or by its number within the relevant feature.
- Record triage state in a `Status:` line near the top. Use the strings in [Triage labels](triage-labels.md).
- Append comments under `## Comments` at the end of the ticket.

## Wayfinding

For `/wayfinder`, keep `.scratch/<effort>/map.md` and number child tickets under `.scratch/<effort>/issues/` from `01` using the same filename pattern. Child tickets carry their question in the body and a `Type:` line (`research`, `prototype`, `grilling`, or `task`). Record dependencies in `Blocked by: NN, NN`. A ticket is unblocked when every listed dependency has `Status: resolved`.

Pick the lowest-numbered open, unblocked, unclaimed ticket. Save `Status: claimed` before starting. To resolve, append `## Answer`, set `Status: resolved`, and add the gist and a link under `## Decisions so far` in `map.md`.
