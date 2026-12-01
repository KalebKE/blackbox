The dialog that chooses the model which sizes PRs into work units.

Source: `src/components/assessor-settings.tsx` (local mode; team mode links to the team settings page instead).

**Provide:** the current assessor configuration and provider list from `GET /api/v1/settings/assessor`.

- Fields: an "Automatically assess new PRs" toggle (`accent-violet`), Provider, Model, API key (with a "Saved" or "From environment" note in `status-ok`, or "Not configured" in `text-key-missing`), and an Advanced section for the endpoint and input/output rates.
- The dialog is `bg-pill` with a `border-dialog` frame, `radius-9`, `dialog-width`, `shadow-dialog` over `scrim`. Fields sit on `surface-input` with `border-input`.
- Errors appear in an `error-bg` box with `error-border` and `error-text`, plus a "Reload settings" link. The footer note reads "Applies to future assessments. Existing results keep their assessor version."
