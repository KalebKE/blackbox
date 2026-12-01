The top bar: the mark and wordmark on the left, the single Efficiency tab on the right.

Source: the `<nav className="topnav">` in `src/app/layout.tsx`.

- The wordmark is lowercase `blackbox` in `brand-name`, with `flight recorder` in `brand-sub` (`text-faint`).
- The active tab is `text-primary` with a 1px `accent-purple` underline. Efficiency is the only page; don't add tabs for sections of it.
- Below 700px the bar wraps instead of shrinking the labels.
