The time-range select and the Filters panel that scopes the whole page.

Source: `src/components/dashboard-filters.tsx` and the form in `src/app/page.tsx`.

**Provide:** the current `range` (`30` | `90` | `all`), `activeCount` (filters differing from defaults), and the filter fields as children.

- The panel is a three-column grid (two below 700px) on `surface-panel` with a `border-control` frame: Repository, Model, Outcome, From, To, Cost, Model combination, Task, Task size, Scope, Cohort, Interval, Assessor.
- Changing the time range submits immediately; the panel's fields apply with Apply. "Reset filters" returns to defaults, and Escape closes the panel and returns focus to the toggle.
- Active selections appear as `accent-violet` chips with "Clear selection ×".
