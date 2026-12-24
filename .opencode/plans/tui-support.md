# TUI support for Peak Usage

## Goal

Add a `./tui` part to `opencode-peak-usage` so the Terminal UI shows the same
peak/off-peak status cue and pricing details as the OpenCode Desktop GUI plugin,
using the same live catalogs and no hardcoded pricing data.

## Design

- Extract host-independent catalog cache, refresh, TTL/retry, status and
  presentation logic from `gui/init.ts` into shared TypeScript modules:
  - `gui/shared/engine.ts`: sources, cache entries, persistence, refresh dedupe,
    `statusForModel`, `maybeRefresh`, `refreshForModel`.
  - `gui/shared/present.ts`: labels, tones, titles, rates, window text, endpoint rows,
    freshness/source notes, toast content, detail sections.
- Keep `gui/shared/catalog.ts` and `gui/shared/schedule.ts` as the pure parsing/evaluation
  modules shared by both parts.
- Refactor `gui/init.ts` to consume the engine/presenter while preserving every
  existing pill, popover, command and timing behavior.
- Add `tui/index.tsx` exported as `./tui` via `@opencode/plugin/tui`:
  - Solid reactivity for the selected model (`context.ui.model.current()`),
    a minute-aligned clock signal, and engine change notifications.
  - A `session.composer.top` pill (peak, lead-hour, unknown; hidden otherwise)
    using the same labels/tones as the GUI.
  - `/peak-usage` slash command: refresh active catalog, then show the status
    toast.
  - A palette command to open a large dialog with the full status, next window,
    rates or per-endpoint breakdown, schedule, source freshness/error, and
    cached details on failure.
  - Persistent TUI storage via `context.storage.store` for `catalog` and
    `openrouterEndpoints` using the same cache schema as the GUI stores.
  - Minute-aligned local evaluation only; catalog refresh remains gated by TTL
    and 60-second failure retry. Cleanup timers/effects/disposables on unload.
  - Fetch public GET catalog URLs with a timeout via host `fetch`.
- Package:
  - Export `"./tui": "./tui/index.tsx"`, include `"tui"` in `files`.
  - Add TUI peer dependencies (`@opentui/core`, `@opentui/solid`, `solid-js`)
    as optional peers and matching dev dependencies for typechecking.
  - Add `tui/tsconfig.json` and include it in `npm run typecheck`.
  - Extend `scripts/check.ts` to require the TUI export/entry and keep version
    sync checks.
- Tests: add `test/tui.test.ts` covering engine/presenter behavior and the TUI
  status/refresh/storage flow with fake host/time/fetch. Keep existing GUI
  tests passing unchanged.
- Docs: update README (TUI install, cue, command, detail dialog, timing),
  AGENTS.md invariants (TUI is now in scope; shared modules), and version bump
  to `0.0.1-dev.1` across `package.json`, lockfile, and `gui/plugin.toml`.
