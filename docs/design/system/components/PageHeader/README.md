The page heading row: title, cohort counts, and the Settings and Refresh actions.

Source: `header.efficiency-title` in `src/app/page.tsx`.

**Provide:** the priced, linked and imported PR counts.

- Counts read "N priced PRs · N linked · N imported" in `text-label` at 12px (10px below 900px).
- Actions sit at the right edge: Settings (gear glyph, opens the assessor dialog; a link to team settings in team mode), then Refresh.
- Refresh reloads the server data; the page also refreshes itself every 60 seconds unless a field has focus.
