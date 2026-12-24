# AGENTS.md

Guidance for agents and contributors working on **Peak Usage** (`opencode-peak-usage`).

## Project at a glance

- OpenCode Desktop GUI-only plugin. Plugin id: `peak-usage`; GUI contract: `1.22`.
- Version: `0.0.1-dev.0`. Package version, `package-lock.json`, and `gui/plugin.toml` must stay in sync.
- Runtime: plain CommonJS `.js` under `gui/`, loaded directly by Desktop. There is no build step and no server or TUI half.
- Purpose: a composer pill for the selected model:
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
- Dependencies: `@opencode/plugin` (types and host contract) and `typescript` are dev-only. Runtime host APIs are provided by Desktop.

## Read first

1. `README.md` — user-facing behavior, provider scope, OpenRouter assumptions, sources, install, limitations.
2. `gui/plugin.toml` — manifest, capabilities, stores, contract.
3. `gui/init.js` — host wiring, source cache entries, pill, popovers, command, timers, fetch and unknown state.
4. `gui/catalog.js` — Go catalog and OpenRouter per-model endpoint parsing, cache validation, lookup, formatting.
5. `gui/schedule.js` — Go multiplier rules, OpenRouter per-endpoint override rules, endpoint aggregation, next-window spans, window text.
6. `test/*.test.js` — pure unit tests plus mocked-host GUI integration tests.
7. `scripts/check.js` — manifest/version/store/syntax checks used by `npm run verify`.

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
6. **Manifest constraints.** Keep `contract = "1.22"`, `capabilities = ["network"]`, and both declared stores (`catalog`, `openrouterEndpoints`). Do not add server/TUI parts unless the user explicitly asks for them. Do not introduce credential use, private APIs, or non-public network calls.
7. **Timing and state behavior.** Cache entries: Go has one global entry (cache key `""`); OpenRouter has one entry per selected model id, with an `openrouter/` provider prefix stripped only when an `author/slug` remains (so `openrouter/openai/gpt-6` keys as `openai/gpt-6`, while `openrouter/auto` keeps its full author/slug id). Fresh cached entries render immediately. Catalogs are fetched lazily only when a model from that provider is selected. The clock is re-evaluated once per minute, just after `:00` on the host clock, and immediately on model/session switches, focus/visibility changes, and manual refreshes. Minute checks are local and must not fetch unconditionally. Network refresh happens only when the active cache entry is missing, ≥10 minutes old, or a previous refresh failed and the ≥60-second retry gate has passed (plus explicit manual refresh). Do not restore a per-second polling loop. A backward clock jump must not turn the retry gate into a loop.
8. **Off-peak visibility threshold.** Scheduled off-peak pills are shown only within **60 minutes (`OFFPEAK_LEAD_MS`, inclusive)** of the next peak; otherwise hidden. Go uses `Peak Usage Soon`; OpenRouter uses `Peak Usage Soon` when all timed endpoints align, else `Peak usage possible soon`. Keep visibility/state transitions in `buildSignature()` so the one-hour threshold triggers a view invalidation on the minute check. Do not add per-second polling to catch the threshold.
9. **Versioning.** Start changes within `0.0.1-dev.N` unless asked otherwise. Bump `package.json` (`npm version ... --no-git-tag-version`), `package-lock.json`, and `gui/plugin.toml` together.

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

- `gui/init.js` owns all host state and side effects. `Source` objects hold a `Map<key, CacheEntry>`; Go uses key `""`, OpenRouter uses the model id. Each entry holds parsed data, fetch state, last error, compiled endpoint rules, and Go's per-model rule cache.
- `gui/catalog.js` and `gui/schedule.js` are pure, host-free, and unit-tested. Keep them that way.
- On refresh start, keep the previous `lastError` so the pill remains unknown while retrying. Clear `lastError` only on a successful parse/store. `shouldRefresh()` treats `lastError` as stale.
- `persistSource()` stores Go's catalog as `{version, fetchedAt, models}` and OpenRouter's endpoint cache as `{version, models: { [modelId]: { fetchedAt, id, name, timed, flat } }}`, keeping up to 12 recent OpenRouter models.
- `buildSignature()` drives view invalidation; it includes model, Go status/factor/next transition/off-peak visibility, OpenRouter plan kind/factors/next aggregate window/per-endpoint timed states/flat count, and active cache-entry freshness/error. Update it if a new visible state is added.
- The clock timer sleeps to the next minute boundary (`:00` + a small guard) and re-waits if it wakes early. It calls `syncView()` and `maybeRefresh()` once per minute. `syncView()` only evaluates cached data; `maybeRefresh()` must remain gated by `shouldRefresh()` so healthy entries are not fetched on every minute tick. Model/session, focus, visibility, and `Composer.PickerChanged` handlers call these immediately, so switching models does not wait for the minute tick.
- The detail popover has three render paths:
  - **Go scheduled:** current billing, full next opposite-state window (`nextOppositeWindow`), rates, schedule.
  - **OpenRouter endpoint-aware:** current aggregated state and detail, aggregate next window, timed endpoint rows (provider/tag, current state, exact current rates from `rule.pricesByFactor`, peak windows), flat endpoint count/names, routing note.
  - **Unknown:** failure plus labelled cached details (Go scheduled or OpenRouter endpoint plan included).
  All next-window ranges show local time with the UTC range in parentheses via `windowNodes()`/`windowRangeText()`. Do not reduce this to only the next transition instant.
- OpenRouter aggregate `nextWindow` semantics: when currently peak (all-peak or mixed) it is the next span where no timed endpoint is peak; when currently off-peak it is the next span where any timed endpoint is peak. Headings: `Next off-peak window` / `Next all-off-peak window` / `Next peak window` / `Next possible peak window`.

## Coding conventions

- `gui/*.js` are CommonJS and type-checked by `tsc -p gui/tsconfig.json` with `checkJs` and the host ambient types. Use JSDoc annotations where needed; keep `npm run typecheck` clean.
- Use only host APIs present in the `@opencode/plugin` GUI declarations. Guard optional/cross-version service calls in `safeConnect` or `try/catch`.
- Use semantic color tokens (`text-weak`, `status-warning`, `status-success`, `status-danger`) and `ui.*` nodes from the host. Do not inject CSS or depend on DOM APIs.
- Pill labels and tones:
  - Go peak: `Peak usage ×N`, tone `warning`. Go off-peak lead hour: `Peak Usage Soon`, tone `success` (or `Peak usage possible soon`, tone `warning` for OpenRouter partial sets). Unknown: `Peak usage unknown`, tone `warning`. Off-peak outside the lead hour/flat: `null` (hidden).
  - OpenRouter: `Peak usage ×N` / `Peak usage varies` / `Peak usage possible` / `Peak usage possible soon` → `warning`; definitive `Peak Usage Soon` → `success`; off-peak farther out/flat → hidden.
  - Icon is always `peak-usage:clock`.
- The minute-aligned timer uses `task.spawn` + `task.wait(seconds)` targeting the next `:00` on `System.Now()` plus a 20 ms guard; background host work must not throw unhandled rejections. Do not replace it with `task.wait(1)` or any per-second polling.
- Network: only `Http.FetchAsync` public GET requests to the Go catalog URL or the selected OpenRouter model's `/endpoints` URL (encode path segments) with `Accept: application/json`; never read or print credentials.
- Keep strings synchronous in `show`/`renderMenu`. Read values from cached/derived state only.
- Tests use `node:test`, deterministic fake clocks, mocked host services, and no real network access. Fixture catalog payloads live in tests; production code must remain data-free.
- No new runtime dependencies. Avoid adding build tooling unless necessary.

## Verification

Run before finishing any change:

```sh
npm install
npm run verify
```

`verify` runs:

1. `npm run check` — package/plugin version sync, id/contract/entry checks, network and store declarations, icon/README/AGENTS/LICENSE presence, JS syntax checks.
2. `npm run typecheck` — host GUI types and JSDoc checkJs.
3. `npm test` — schedule, catalog, and mocked GUI integration tests (49 tests at the time of writing).

Useful targeted runs:

```sh
npm run check
npm run typecheck
npm test
node --test test/gui.test.js
```

Manual Desktop load check (fresh temp Rune root; command may keep running, so use a timeout):

```sh
RUNE_DIRS_ROOT=/tmp/peak-usage-rune \
  timeout 20 opencode-desktop --plugin-dir "$PWD" --plugin-index
```

Look for `plugin: peak-usage` and the `peak-usage.status` command in the output. Editing files under `gui/` changes the plugin approval hash, so Desktop asks for approval again and will not hot-reload unless launched/restarted appropriately.

## Documentation expectations

- Keep `README.md` aligned with behavior, especially pill states, OpenRouter endpoint-aware aggregation and labels, the popover's next-window and endpoint breakdown sections, local-time/UTC-parentheses formatting, failure semantics, timing/catalog-refresh cadence, catalog fields, manifest constraints, and limitations.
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
