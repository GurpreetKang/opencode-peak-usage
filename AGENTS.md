# AGENTS.md

Guidance for agents and contributors working on **Peak Usage** (`opencode-peak-usage`).

## Project at a glance

- OpenCode Desktop GUI and TUI plugin. GUI plugin id: `peak-usage`; GUI contract: `1.22`. TUI plugin id: `peak-usage.tui`.
- Version: `0.0.1-dev.1`. Package version, `package-lock.json`, and `gui/plugin.toml` must stay in sync.
- Runtime: TypeScript ESM (`"type": "module"`). Desktop GUI entry `gui/init.ts` imports host modules from `@opencode/plugin` and `@opencode/ui`; shared host-agnostic modules live in `gui/shared/` (`engine.ts`, `present.ts`, `catalog.ts`, `schedule.ts`, `types.ts`). TUI is `tui/index.tsx` loaded through OpenCode's TUI plugin API and Solid JSX. `server.ts` is an empty server part so an `opencode.json` package entry exposes the TUI part. OpenCode's loaders transpile the TypeScript sources directly; there is no build step and no emitted `.js` source.
- Purpose: a status cue for the selected model (Desktop composer pill; TUI prompt-footer pill with click-to-open details dialog and `/peak-usage`):
  - **OpenCode Go:** `Peak usage ×N` during peak; `Peak Usage Soon` (green clock icon + text) while off-peak only within 60 minutes of the next peak; hidden when off-peak farther out; `Peak usage unknown` on refresh failure; hidden for flat Go models.
  - **OpenRouter (endpoint-aware):** fetches the selected model's endpoint list and evaluates every listed endpoint independently. Definite labels only when every endpoint agrees:
    - all endpoints peak with the same multiplier → `Peak usage ×N`
    - all endpoints peak with different multipliers → `Peak usage varies`
    - some endpoints peak while others are off-peak/flat → `Peak usage possible`
    - no endpoint peak, all endpoints time-priced and aligned, next peak within 60 minutes → `Peak Usage Soon`
    - no endpoint peak, some endpoint enters peak within 60 minutes but not all align or flat endpoints exist → `Peak usage possible soon`
    - no endpoint peak farther out → hidden; no timed endpoints → flat/hidden
    - refresh failure → `Peak usage unknown`
  - Other providers are unsupported and hidden.
- **Host loader checks.** Run `npm run test:loaders` (part of `npm run verify`) after every change. It must load the plugin in a temporary Desktop GUI instance (`opencode-desktop --plugin-dir ... --plugin-index` with isolated `RUNE_DIRS_ROOT`) and a fully isolated temporary TUI instance (headless TUI with `--standalone` and temp `OPENCODE_CONFIG_DIR`, cwd, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME`), confirming the Desktop plugin reports `On` with its command and the TUI executes plugin setup with no `Plugin failed` state. Mocked tests cannot catch Desktop/TUI module-loader incompatibilities.
- Dependencies: `@opencode/plugin` (types and host contract), `@opencode/theme`, `@opentui/core`, `@opentui/solid`, `@types/bun`, `@types/node`, `solid-js`, and `typescript` are dev-only for typechecking/testing; Bun runs tests and scripts during development. OpenCode provides the runtime host modules and transpiles the TypeScript sources directly. No runtime dependencies. TUI peers are optional in `peerDependencies`.

## Read first

1. `README.md` — user-facing behavior, provider scope, OpenRouter assumptions, sources, Desktop/TUI install and usage, limitations.
2. `gui/plugin.toml` — Desktop manifest, capabilities, stores, contract.
3. `gui/shared/types.ts` — shared catalog, schedule, cache, engine, presentation types.
4. `gui/shared/engine.ts` — shared cache entries, TTL/retry gates, fetch/parse/persist, status evaluation.
5. `gui/shared/present.ts` — shared pill labels/tones, titles, rates, next-window/endpoint text, source notes, toasts, TUI detail lines.
6. `gui/init.ts` — Desktop host wiring, pill, popovers, command, timers, events.
7. `tui/index.tsx` — TUI host wiring: Solid reactivity, footer pill, details dialog, commands, minute timer, storage/fetch.
8. `gui/shared/catalog.ts` — Go catalog and OpenRouter per-model endpoint parsing, cache validation, lookup, formatting.
9. `gui/shared/schedule.ts` — Go multiplier rules, OpenRouter per-endpoint override rules, endpoint aggregation, next-window spans, window text.
10. `server.ts` — empty server part for package loading.
11. `test/*.test.ts` — pure unit tests, mocked Desktop GUI tests, and mocked TUI integration tests.
12. `scripts/check.ts` and `scripts/check-loaders.ts` — manifest/export/source checks and temp host loader checks used by `npm run verify`.

## Non-negotiable invariants

1. **No hardcoded peak pricing data in production code.** Do not put model IDs, schedules, windows, rates, multipliers, or fallback price tables in `gui/`. Everything must come from the live public catalogs:
   - Go: `https://opencode.ai/inference/go/v1/models`, field `cost.multipliers`.
   - OpenRouter: `https://openrouter.ai/api/v1/models/{author}/{slug}/endpoints` for the selected model, each endpoint's `pricing.overrides` with time conditions.
   Test fixtures and README examples are informational/test-only and must not be imported or referenced by `gui/`.
2. **Refresh failure means `Peak usage unknown`.** For a selected model on a supported provider, if the active cache entry's refresh failed, the pill must read `Peak usage unknown` (warning). Never present the cached verdict as current. Cached details belong under `Last known cached pricing` in the popover. Keep the failure visible while retrying until a refresh succeeds with fresh data.
3. **Never guess a schedule.** Unsupported conditions, malformed windows, unknown multiplier shapes, conflicting price levels, invalid data, or an unsupported timed OpenRouter endpoint make that model's schedule unsupported. The pill stays hidden, and `/peak-usage` explains why. Do not fall back to off-peak, a built-in schedule, or model-level OpenRouter pricing.
4. **Provider scope.** Only `opencode-go` and `openrouter` are priced. Other providers hide the pill and the command reports that only those two are supported.
5. **Catalog semantics:**
   - **Go:** UTC condition vocabulary is `utc_days`, `utc_hours`, `utc_minutes`, `all`, `any`, `not`; multiplier `> 1` is peak. Go follows its own catalog schedule — do not add Chinese public holiday handling or other external calendars.
   - **OpenRouter is endpoint-aware:** do not use the top-level model record's `pricing.overrides` from `/api/v1/models`. Fetch the selected model's `/endpoints` list. Endpoints with no time-window override — or whose time-window overrides produce no effective peak window (all prices equal) — are **flat** and recorded separately; endpoints with an effective peak window are evaluated independently.
   - OpenRouter time override rules: `utc_start`/`utc_end` are HHMM UTC clocks, end-exclusive, may wrap midnight; `utc_end: 0` ends at midnight; `utc_days` scopes whole days or listed weekdays. Base price and override prices come from that endpoint; absent override fields inherit the endpoint's base `pricing`. Cheapest scheduled price vector is off-peak; windows above it are peak, normalised against that cheapest vector.
   - Endpoint aggregation: all listed endpoints are counted equally. Definitive labels require every endpoint to agree (and no flat endpoints for peak). Mixed/partial states must use `Peak usage possible`, `Peak usage possible soon`, or `Peak usage varies` as applicable. An empty endpoint list is flat/hidden. An unsupported timed endpoint makes the whole model unsupported.
   - OpenRouter routing/privacy/pinned-provider preferences are unknown; never imply the routed endpoint or per-request bill is guaranteed.
6. **Manifest and package constraints.** Keep GUI `contract = "1.22"`, `capabilities = ["network"]`, and both declared GUI stores (`catalog`, `openrouterEndpoints`). Keep package exports `.` → `./server.ts`, `./gui-experimental` → `./gui/plugin.toml`, and `./tui` → `./tui/index.tsx`, keep `gui`, `tui`, and `server.ts` in `files`, and keep package `"type": "module"`. Do not add server behavior, tools, hooks, or credentials: `server.ts` is only a loading stub. TUI persistent storage uses `context.storage.store` with keys `catalog` and `openrouterEndpoints` wrapping the same cache schemas under `{ saved }`.
7. **Shared engine/presentation, Desktop/TUI parity.** Both parts must use `gui/shared/engine.ts` for caching, refresh, TTL/retry, persistence, and status evaluation, and `gui/shared/present.ts` for labels/tones/titles/details/toasts. Do not duplicate or fork pricing logic, label wording, or cached-details semantics in `gui/init.ts` or `tui/index.tsx`. Keep `gui/shared/catalog.ts`, `gui/shared/schedule.ts`, `gui/shared/engine.ts`, and `gui/shared/present.ts` host-free.
8. **Timing and state behavior.** Cache entries: Go has one global entry (cache key `""`); OpenRouter has one entry per selected model id, with an `openrouter/` provider prefix stripped only when an `author/slug` remains (so `openrouter/openai/gpt-6` keys as `openai/gpt-6`, while `openrouter/auto` keeps its full author/slug id). Fresh cached entries render immediately. Catalogs are fetched lazily only when a model from that provider is selected. The clock is re-evaluated once per minute, just after `:00` on the host clock, and immediately on model/session switches, focus/visibility changes, and manual refreshes. Desktop minute checks are local and must not fetch unconditionally; TUI uses a minute-aligned `setTimeout` to the next boundary plus guard (never a per-second loop). Network refresh happens only when the active cache entry is missing, ≥10 minutes old, or a previous refresh failed and the ≥60-second retry gate has passed (plus explicit manual refresh). Do not restore a per-second polling loop. A backward clock jump must not turn the retry gate into a loop. TUI must clear its timer on cleanup.
9. **Off-peak visibility threshold.** Scheduled off-peak pills are shown only within **60 minutes (`OFFPEAK_LEAD_MS`, inclusive)** of the next peak; otherwise hidden. Go uses `Peak Usage Soon`; OpenRouter uses `Peak Usage Soon` when all timed endpoints align, else `Peak usage possible soon`. Keep visibility/state transitions in `buildSignature()` (Desktop) and in the presenter's `pillFor`/reactive memo (TUI) so the one-hour threshold updates on the minute check. Do not add per-second polling to catch the threshold.
10. **Versioning.** Start changes within `0.0.0-dev.N` unless asked otherwise. Bump `package.json` (`npm version ... --no-git-tag-version`), `package-lock.json`, and `gui/plugin.toml` together.

## Architecture

```text
Composer / session model
        │
        ▼
resolveModel() ──► supported provider? ──no──► pill hidden
        │ yes
        ▼
Cache entry (Go key ""; OpenRouter key = selected modelId):
data, fetchedAt, lastError, fetching/inflight, compiled/ruleCache
        │
        ├─ lastError set ──► "Peak usage unknown" + cached details in popover
        ├─ no data ────────► hidden while first fetch is in flight; failure becomes unknown
        │
        ├─ Go entry: findGoModel → buildRule →
        │     peak ×N / Peak Usage Soon (≤1h) / hidden / flat / unsupported
        │
        └─ OpenRouter entry: compileOpenRouterEndpoints (one rule per timed endpoint)
              → classifyOpenRouterEndpoints(now, 60m lead):
                 all-peak-same / all-peak-varies / mixed / soon / possible-soon / offpeak / flat
                 or unsupported
```

- `gui/shared/engine.ts` owns all host state and side effects. Expose `Source` objects as a `Map<key, CacheEntry>`; Go uses key `""`, OpenRouter uses the model id. Each entry holds parsed data, fetch state, last error, compiled endpoint rules, and Go's per-model rule cache. Desktop and TUI adapt this engine to their host fetch/store/clock.
- `gui/shared/catalog.ts` and `gui/shared/schedule.ts` are pure, host-free, and unit-tested. `gui/shared/engine.ts` and `gui/shared/present.ts` are also host-free (injected fetch/store/clock/date formatting). Keep them that way.
- On refresh start, keep the previous `lastError` so the pill remains unknown while retrying. Clear `lastError` only on a successful parse/store. `shouldRefresh()` treats `lastError` as stale.
- `persistSource()` stores Go's catalog as `{version, fetchedAt, models}` and OpenRouter's endpoint cache as `{version, models: { [modelId]: { fetchedAt, id, name, timed, flat } }}`, keeping up to 12 recent OpenRouter models. Desktop persists via `Store.Value`; TUI persists via `context.storage.store` under the same names wrapped as `{ saved }`.
- `buildSignature()` drives Desktop view invalidation; it includes model, Go status/factor/next transition/off-peak visibility, OpenRouter plan kind/factors/next aggregate window/per-endpoint timed states/flat count, and active cache-entry freshness/error. Update it if a new visible state is added. TUI reactivity comes from the engine `onChange` revision signal, the minute `now` signal, and the reactive selected model.
- The Desktop clock timer sleeps to the next minute boundary (`:00` + a small guard) and re-waits if it wakes early. It calls `syncView()` and `maybeRefresh()` once per minute. `syncView()` only evaluates cached data; `maybeRefresh()` must remain gated by `shouldRefresh()` so healthy entries are not fetched on every minute tick. Model/session, focus, visibility, and `Composer.PickerChanged` handlers call these immediately, so switching models does not wait for the minute tick. The TUI uses a minute-aligned `setTimeout` to the next boundary plus guard that updates the `now` signal and calls `maybeRefresh()`; a model-change effect calls `maybeRefresh()` immediately.
- The TUI footer pill is appended to `prompt.footer.status` as a colored dot (`●`) plus label, matching sibling status indicators. Clicking it (left button, normal mode only) opens the reactive pricing dialog; `[ Refresh pricing ]` refreshes in place and `[ Close ]` closes it. `/peak-usage` refreshes and reports via toast; `Peak Usage: Open pricing details` opens the dialog.
- The detail popover (Desktop) and details dialog (TUI) have three render paths, both built from `gui/shared/present.ts` text:
  - **Go scheduled:** current billing, full next opposite-state window (`nextOppositeWindow`), rates, schedule.
  - **OpenRouter endpoint-aware:** current aggregated state and detail, aggregate next window, timed endpoint rows (provider/tag, current state, exact current rates from `rule.pricesByFactor`, peak windows), flat endpoint count/names, routing note.
  - **Unknown:** failure plus labelled cached details (Go scheduled or OpenRouter endpoint plan included).
  All next-window ranges show local time with the UTC range in parentheses via `windowRangeText()`/`windowNodes()`. Do not reduce this to only the next transition instant.
- OpenRouter aggregate `nextWindow` semantics: when currently peak (all-peak or mixed) it is the next span where no timed endpoint is peak; when currently off-peak it is the next span where any timed endpoint is peak. Headings: `Next off-peak window` / `Next all-off-peak window` / `Next peak window` / `Next possible peak window`.

## Coding conventions

- `gui/` and `server.ts` are TypeScript ESM (`"type": "module"` in `package.json`), type-checked by `tsc -p gui/tsconfig.json` and the root `tsconfig.json` (server and scripts). Shared modules use `.js` import specifiers that resolve to the `.ts` files (`gui/shared/engine.js` → `engine.ts`) under OpenCode's loaders, Bun, and TypeScript Bundler resolution; keep `npm run typecheck` clean.
- `tui/index.tsx` is Solid TSX with `/** @jsxImportSource @opentui/solid */`, type-checked by `tsc -p tui/tsconfig.json`. Import `Plugin` from `@opencode/plugin/tui`; use `context.ui.model.current()` reactively inside Solid computations/memos. Import shared modules statically as ESM from `../gui/shared/engine.js`, `../gui/shared/present.js`, or `../gui/shared/types.js`; they are TypeScript source files resolved from the `.js` specifiers. Wrap reactive state/memos/effects in `createRoot`, keep `context.ui.slot` and `context.keymap.layer` registrations outside that root (so they keep the host's Solid context), and return a cleanup that sets disposed, clears the timer, unregisters the slot, and disposes the root.
- Use only host APIs present in the `@opencode/plugin` GUI/TUI declarations. Guard optional/cross-version service calls in `safeConnect` or `try/catch`.
- Use semantic color tokens (`text-weak`, `status-warning`, `status-success`, `status-danger`) for Desktop and `context.theme.text.feedback.{warning,success,error}.base` / `context.theme.text.muted` for TUI. Do not inject CSS or depend on DOM APIs.
- Pill labels and tones (shared in `gui/shared/present.ts`):
  - Go peak: `Peak usage ×N`, tone `warning`. Go off-peak lead hour: `Peak Usage Soon`, tone `success` (or `Peak usage possible soon`, tone `warning` for OpenRouter partial sets). Unknown: `Peak usage unknown`, tone `warning`. Off-peak outside the lead hour/flat: `null` (hidden).
  - OpenRouter: `Peak usage ×N` / `Peak usage varies` / `Peak usage possible` / `Peak usage possible soon` → `warning`; definitive `Peak Usage Soon` → `success`; off-peak farther out/flat → hidden.
  - Desktop icon is always `peak-usage:clock`; TUI renders `●` in the tone color plus the label text in the base text color, inside `prompt.footer.status`.
- Desktop minute-aligned timer uses `task.spawn` + `task.wait(seconds)` targeting the next `:00` on `System.Now()` plus a 20 ms guard; background host work must not throw unhandled rejections. Do not replace it with `task.wait(1)` or any per-second polling. TUI timer uses a single `setTimeout` targeting the next `:00` on `Date.now()` plus `MINUTE_GUARD_MS` and reschedules; cancel it on cleanup.
- Network: Desktop uses `Http.FetchAsync`; TUI uses host `fetch` with abort timeout. Both only make public GET requests to the Go catalog URL or the selected OpenRouter model's `/endpoints` URL (encode path segments) with `Accept: application/json`; never read or print credentials.
- Keep strings synchronous in `show`/`renderMenu`/slot renders. Read values from cached/derived state only.
- TUI dialog buttons use clickable `<box onMouseUp={...}>` elements and ignore non-left buttons; the pill ignores clicks in shell prompt mode. UI text in TUI details comes from `presenter.detailFor` so Desktop and TUI wording stay aligned.
- Tests are TypeScript run with Bun: `bun test` for pure/GUI tests (`npm test`) and `bun --conditions=browser run` + mocked `@opentui/solid/jsx-runtime` for the TUI integration test (`npm run test:tui`). Desktop GUI tests use Bun's `mock.module` for `@opencode/plugin`/`@opencode/ui`. Tests are type-checked by `test/tsconfig.json` as part of `npm run typecheck` (relaxed `strict`/nullability for assertion-heavy test code, but real import/interface/property errors fail). Deterministic fake clocks, mocked host services, and no real network access. Fixture catalog payloads live in tests; production code must remain data-free.
- No new runtime dependencies. Avoid adding build tooling unless necessary.

## Verification

Run before finishing any change:

```sh
npm install
npm run verify
```

`verify` runs:

1. `npm run check` — package/plugin version sync, export/entry checks (`.` server stub → `./server.ts`, `./gui-experimental` → `gui/plugin.toml`, `./tui` → `tui/index.tsx`), TypeScript `entry = "init.ts"`, package `"type": "module"`, shared TypeScript module presence/ESM checks, network and store declarations, icon/README/AGENTS/LICENSE presence.
2. `npm run typecheck` — `tsc` for GUI (`gui/tsconfig.json`, including `gui/init.ts` and `gui/shared/*.ts`), TUI (`tui/tsconfig.json`), tests (`test/tsconfig.json`), and root `tsconfig.json` (server and scripts).
3. `npm test` — Bun-run `node:test` unit tests for schedule/catalog and mocked Desktop GUI integration tests (50 tests at the time of writing).
4. `npm run test:tui` — Bun TUI integration test with mocked Solid JSX runtime and TUI host (pill, details dialog, `/peak-usage`, storage, OpenRouter labels, cleanup).
5. `npm run test:loaders` — real loader smoke tests in **temporary, isolated** host instances:
   - OpenCode Desktop GUI host: `opencode-desktop --plugin-dir <root> --plugin-index` with an isolated `RUNE_DIRS_ROOT`; requires `plugin: peak-usage ... On`, the `peak-usage.status` command, and no plugin errors. This verifies `gui/init.ts` (and shared TypeScript) load in Desktop.
   - OpenCode TUI CLI host: launches the TUI headlessly with `--standalone` against temp `OPENCODE_CONFIG_DIR`, cwd, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME` with the plugin listed and a temp `PEAK_USAGE_TUI_LOAD_MARKER` path, then requires the plugin setup to complete (marker written) with no `Plugin failed` state. This verifies `server.ts`, `tui/index.tsx`, and shared TypeScript load in the TUI.

   Set `OPENCODE_DESKTOP_EXE` / `OPENCODE_CLI_EXE` if the hosts are not in their standard locations. **Every change must pass these real temp GUI and TUI loader checks before finishing; mocked tests do not exercise the real Desktop/TUI module loaders.**

Useful targeted runs:

```sh
npm run check
npm run typecheck
npm test
npm run test:tui
npm run test:loaders
bun test test/gui.test.ts
bun --conditions=browser run test/tui.test.ts
```

Manual Desktop load check (fresh temp Rune root; command may keep running, so use a timeout):

```sh
RUNE_DIRS_ROOT=/tmp/peak-usage-rune \
  timeout 20 opencode-desktop --plugin-dir "$PWD" --plugin-index
```

Look for `plugin: peak-usage` and the `peak-usage.status` command in the output. Editing files under `gui/` changes the plugin approval hash, so Desktop asks for approval again and will not hot-reload unless launched/restarted appropriately. For TUI, load the package in a test config and confirm the Peak Usage footer pill, `/peak-usage`, and the palette/details dialog; check the TUI logs for plugin load errors.

## Documentation expectations

- Keep `README.md` aligned with behavior, especially pill states (Desktop and TUI), OpenRouter endpoint-aware aggregation and labels, the popover/TUI dialog's next-window and endpoint breakdown sections, local-time/UTC-parentheses formatting, failure semantics, timing/catalog-refresh cadence, catalog fields, manifest constraints, TUI install/commands, and limitations.
- Keep the TUI description explicit: `prompt.footer.status` pill with click-to-open details dialog, `[ Refresh pricing ]`/`[ Close ]` controls, `/peak-usage` toast, `Peak Usage: Open pricing details` palette command, same storage cache schemas, and optional host-provided TUI peers.
- Keep the OpenRouter assumptions explicit: all listed endpoints are counted equally, routing/pins/privacy preferences are unknown, definitive wording requires all endpoints to agree, and actual billing can be provider-dependent.
- If behavior, files, commands, or invariants change, update this `AGENTS.md` in the same change.
- Clearly label any catalog examples in docs as informational snapshots — never as built-in defaults.
- Document the `Peak Usage Soon` lead-hour state and the rule that off-peak is hidden more than one hour before the next peak.
- Keep the distinction explicit: minute checks are local status evaluations; catalog fetch/TTL/retry are separate; failed refreshes produce `Peak usage unknown`.

## Common pitfalls

- Clearing `lastError` at fetch start makes failures look like stale verdicts; don't do that.
- Returning `null` on refresh failure hides the failure; supported providers must show `Peak usage unknown`.
- Using OpenRouter's model-level `pricing.overrides` instead of the selected model's `/endpoints` data breaks endpoint-aware behavior and mislabels mixed providers as definitive peak.
- Calling a mixed endpoint set `Peak usage ×N` or `Peak Usage Soon` hides provider-dependent billing; use `Peak usage possible` / `Peak usage possible soon`, and `Peak usage varies` when multipliers differ.
- Treating a missing Go catalog entry as flat (or an empty OpenRouter endpoint list as unsupported) is wrong; Go absence is unknown, empty OpenRouter endpoints are flat/hidden.
- Forgetting to compare all token price components or mishandling `utc_end: 0`/wrap windows corrupts schedules.
- Adding model allowlists, holiday calendars, fallback rates, or model-level OpenRouter fallbacks violates the no-hardcoded-data/endpoint-aware rules.
- Editing only `package.json` version leaves `gui/plugin.toml`/lock out of sync and fails `npm run check`.
- Restoring `task.wait(1)` or per-second clock polling increases wakeups and violates the timing contract; keep the once-per-minute `:00` schedule and event-driven model switches.
- Showing the off-peak pill more than an hour before the next peak violates the visibility threshold; inside the hour Go/definite OpenRouter uses `Peak Usage Soon` with the green clock icon. Ensure the threshold/state is part of `buildSignature()` or the pill will not update on time.
