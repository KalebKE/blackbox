Buttons and toggles used across the dashboard.

Sources: `.refresh-button` (Settings trigger and Refresh), `.comparison-filter-toggle` (Filters), and `.settings-actions` buttons in the assessor dialog.

- **Header buttons** (`.refresh-button`): `bg-pill` fill, `border-strong` 1px, `radius-3`. A gear glyph precedes Settings.
- **Filter toggle**: slider glyph + "Filters", `border-tabs`, `radius-5`. When open it takes `surface-selected`, `border-selected` and `text-active`; a `surface-badge` count shows how many filters differ from the defaults.
- **Dialog actions**: plain buttons with `border-input`; the one primary action, "Save settings", is `action-primary` with `action-primary-border` and an `on-action-primary` label.
- Labels are short verbs or nouns in sentence case. Use one primary button per dialog and none on the page itself.
