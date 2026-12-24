# Peak Usage for OpenCode

<a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-built-with-a-dark-20.svg"><img alt="Built with OpenCode" src="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" height="20"></picture></a>
<a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-works-with-a-dark-20.svg"><img alt="Works with OpenCode" src="https://opencode.ai/brand/badges/opencode-works-with-a-light-20.svg" height="20"></picture></a>

An OpenCode Desktop GUI and TUI plugin that shows whether the selected **OpenCode Go** or **OpenRouter** model is currently billed at **peak usage** prices.

- **Desktop:** adds a composer pill beside the ZDR indicator above the message box.
- **TUI:** adds a status pill to the prompt footer alongside the other status indicators. Click it to open the pricing dialog; `/peak-usage` refreshes pricing and reports status.

## Install

### From npm

```sh
opencode plugin add opencode-peak-usage
```

This installs the package and adds it to your global OpenCode config at `~/.config/opencode/opencode.json(c)`. Both the Desktop GUI part and the TUI part are included in the same package; no separate TUI install or `tui.json` entry is needed. If the release is published under a dist-tag other than `latest`, append it, for example `opencode-peak-usage@dev`.

After installing:

- **OpenCode Desktop:** restart or reopen Desktop and approve **Peak Usage** and its `network` capability when prompted. The composer pill appears for time-priced OpenCode Go and OpenRouter models during peak usage, during the final off-peak hour before peak, or when pricing is unknown.
- **OpenCode TUI:** restart the TUI or run `/reload`. The Peak Usage pill appears in the prompt footer beside the provider and ZDR indicators. Click it in normal prompt mode to open the pricing dialog, run `/peak-usage` to refresh and report status, or use the **Peak Usage: Open pricing details** palette command.
- Verify the install with `opencode plugin list` (expect `peak-usage`) or run `/peak-usage` in a session with an OpenCode Go or OpenRouter model selected.

## Supported providers

Peak Usage supports exactly two providers, identified by the provider ID of the selected model:

| Provider | Provider ID | Coverage |
| --- | --- | --- |
| OpenCode Go | `opencode-go` | Models whose Go catalog entry has time-based `cost.multipliers`. Go models with flat pricing stay hidden. |
| OpenRouter | `openrouter` | **Endpoint-aware:** fetches the selected model's `/api/v1/models/{author}/{slug}/endpoints` list and evaluates each listed endpoint's own `pricing.overrides`. Models with no timed endpoints stay hidden. |
| Any other provider | — | Not supported; pill stays hidden and `/peak-usage` reports that only OpenCode Go and OpenRouter are covered. |

Provider support is decided by the selected model's provider ID, not by model name. No model list or pricing data is built into the plugin; whether a Go or OpenRouter model has peak pricing, and what its windows/rates are, comes from the live catalogs below.

## Pill states

| State | Pill | Meaning |
| --- | --- | --- |
| Peak window — definitive | **Peak usage ×N** (amber) | Go: the model's effective multiplier is above 1. OpenRouter: every listed endpoint is in a peak window with the **same** multiplier `N`. |
| OpenRouter peak — mixed multipliers | **Peak usage varies** (amber) | Every listed endpoint is in a peak window, but their peak multipliers differ. |
| OpenRouter peak — partial | **Peak usage possible** (amber) | Some listed endpoints are in peak windows while others are off-peak or flat. Actual billing depends on OpenRouter routing. |
| Off-peak, peak starts within 1 hour | **Peak Usage Soon** (green clock icon + text) | Go: next peak starts within 60 minutes. OpenRouter: no endpoint is peak now, all listed endpoints are time-priced, and they all enter peak together within 60 minutes. |
| OpenRouter off-peak, partial upcoming peak | **Peak usage possible soon** (amber) | No endpoint is peak now, but at least one timed endpoint enters a peak window within 60 minutes while others are off-peak, enter at a different time, or are flat. |
| Off-peak, more than 1 hour before next peak | *hidden* | Off-peak rates apply, but there is no need to show the cue yet. |
| Catalog refresh failed | **Peak usage unknown** (amber) | Pricing could not be refreshed, so no current peak/off-peak verdict is claimed. Always shown for supported providers, regardless of the hour. |
| Flat model or unsupported provider | *hidden* | The catalog has no time-based pricing for this model, or the provider is neither OpenCode Go nor OpenRouter. |

For Go, at the one-hour threshold before the next peak window starts, the off-peak pill appears as **Peak Usage Soon** with a green clock icon, then becomes **Peak usage ×N** when peak starts. For OpenRouter, the lead-hour pill is definitive (**Peak Usage Soon**) only when every listed endpoint enters the same peak window together; otherwise it uses **Peak usage possible soon**. Outside that final hour, the off-peak state stays hidden. While hidden off-peak, `/peak-usage` still reports Off-peak pricing and the upcoming window.

### Example: final hour before peak

For a Go model (or an OpenRouter model where all endpoints agree) whose next peak starts at `06:00 UTC` and ends at `10:00 UTC`:

| Time (UTC) | Pill |
| --- | --- |
| 04:59 | *hidden* — off-peak, more than 1 hour before peak |
| 05:00 | **Peak Usage Soon** — green clock icon + text (one-hour threshold reached) |
| 05:59 | **Peak Usage Soon** |
| 06:00 | **Peak usage ×2** — amber, peak window started |
| 10:00 | *hidden* — peak ended, next peak is more than 1 hour away |

The threshold is inclusive (`<= 60 minutes` remaining), and transitions are picked up by the minute-aligned status check.

While a stale cached catalog is being refreshed, the last known verdict may show briefly. If that refresh fails, the pill switches to **Peak usage unknown** and stays there until fresh data arrives. Before the very first catalog response, the pill is hidden; if that first load fails, it becomes **Peak usage unknown**.

## On-click popover and TUI pricing dialog

In Desktop, click the pill to open its detail popover; in the TUI, click the footer pill (in normal prompt mode) or run the **Peak Usage: Open pricing details** palette command to open the pricing dialog. Both show (available during peak, during the final off-peak hour, or whenever pricing is unknown):

- **Current billing** — the current state (`Peak usage ×N`, `Peak usage varies`, `Peak usage possible`, `Off-peak`) and a short explanation.
- **Next window** — the entire next opposite-state span, with starts-in countdown, duration, and start–end range in **local time**, with the **UTC range in parentheses**, e.g. `Dec 23, 9:00 PM – 11:00 PM (Dec 24, 04:00–06:00 UTC)`.
  - Go: `Next off-peak window` when currently peak, `Next peak window` when off-peak. A peak window remains one span across multiplier changes.
  - OpenRouter: `Next off-peak window` when all endpoints are peak; `Next all-off-peak window` when endpoint states are mixed; `Next peak window` when all endpoints are time-priced and aligned off-peak; `Next possible peak window` when the next peak is only from some endpoints/off-peak sets.
- **Rates per 1M tokens** (Go) — off-peak and peak input, cached input, output, and (when present) cache-write rates.
- **Timed endpoints** (OpenRouter) — for each endpoint with a time-window override: provider name/tag, current state (`Peak ×N now` / `Off-peak now`), current rates per 1M tokens, and that endpoint's peak windows.
- **Flat endpoints** (OpenRouter) — the count and provider names of endpoints with no time-window override.
- **Schedule** (Go) — the model's weekly peak windows in UTC.
- **Source** — `OpenCode Go model catalog` or `OpenRouter endpoint catalog`, with freshness (`checked just now`, `checked 5 min ago`, …) and any refresh failure.
- **Refresh pricing** — forces a refresh of the active Go catalog or the selected OpenRouter model's endpoint list. Desktop closes the popover while refreshing; the TUI dialog stays open and updates in place (with `[ Refresh pricing ]` and `[ Close ]` controls).
- For OpenRouter, a note explains that routing decides which listed endpoint bills each request and that pinned/routing preferences can narrow the eligible set.

If pricing is **unknown** because a refresh failed, the popover/dialog explains the error and places any cached information under **Last known cached pricing** — including cached status, next window, and OpenRouter endpoint breakdown. Cached data is never presented as the current verdict.

The `/peak-usage` command refreshes the active Go catalog or selected OpenRouter model's endpoint list and reports status in a toast (Desktop and TUI).

## Data sources

No peak pricing data is hardcoded in the plugin: there are no built-in model IDs, schedules, windows, multipliers, or rates. Everything comes from the live public catalogs below.

| Provider | Public source | Time-based pricing field |
| --- | --- | --- |
| OpenCode Go (`opencode-go`) | `https://opencode.ai/inference/go/v1/models` | `cost.multipliers[]` |
| OpenRouter (`openrouter`) | `https://openrouter.ai/api/v1/models/{author}/{slug}/endpoints` for the selected model | Each endpoint's `pricing.overrides[]` with `utc_start`, `utc_end`, and/or `utc_days` |

Each provider has its own persistent cache: `catalog` for Go and `openrouterEndpoints` for OpenRouter's per-model endpoint data. A catalog is fetched lazily, only when a model from that provider is selected.

### Evaluation rules

- **OpenCode Go:** conditions (`utc_days`, `utc_hours`, `utc_minutes`, `all`, `any`, `not`) are compiled into a seven-day UTC minute profile. A multiplier above `1` is peak. Base token prices come from `cost.text`. Go follows its own catalog schedule; Chinese public holidays are not treated as off-peak unless the catalog says so.
- **OpenRouter:** each endpoint in the selected model's endpoint list is evaluated independently:
  - Endpoints without a time-window override, or whose time-window overrides never change the price (no effective peak window), are **flat** and never produce a peak state.
  - Endpoints with timed overrides use the same UTC window rules: `utc_start`/`utc_end` are HHMM UTC clocks, end-exclusive, and may wrap midnight; `utc_end: 0` ends at midnight; `utc_days` scopes whole days or listed weekdays. The cheapest scheduled price vector is off-peak; windows above it are peak, normalised against that cheapest vector for the multiplier. Override fields inherit the endpoint's base `pricing` when absent.
  - Aggregation across all **listed** endpoints:

| Listed endpoint results | Pill / popover state |
| --- | --- |
| All endpoints peak with the same multiplier | `Peak usage ×N` |
| All endpoints peak with different multipliers | `Peak usage varies` |
| Some endpoints peak, others off-peak or flat | `Peak usage possible` |
| No endpoint peak; all endpoints time-priced and aligned, next peak within 1h | `Peak Usage Soon` |
| No endpoint peak; some timed endpoint peaks within 1h, but not all align or flat endpoints exist | `Peak usage possible soon` |
| No endpoint peak and no peak within 1h | off-peak (hidden) |
| No timed endpoints at all | flat (hidden) |

- Any condition the plugin cannot evaluate on a timed endpoint (a future OpenRouter condition field, a malformed window, an unknown multiplier shape, conflicting price levels, or invalid data) makes that model's schedule unsupported instead of guessing. The pill stays hidden and `/peak-usage` explains why.

### OpenRouter endpoint assumptions

OpenRouter time-based pricing belongs to **provider endpoints**, not to a model uniformly. This plugin's OpenRouter handling is endpoint-aware, with these remaining assumptions:

- It fetches the selected model's `/endpoints` list and evaluates **every listed endpoint equally**. It does **not** know your OpenRouter provider-routing preferences, privacy settings, availability filters, or provider pin, so the actual routed endpoint may be a subset of the listed set.
- Labels are conservative: definitive wording (`Peak usage ×N`, `Peak Usage Soon`) is used only when **all** listed endpoints agree. If some endpoints are peak/off-peak/flat — or have different windows/multipliers — the pill says **Peak usage possible** / **Peak usage possible soon** / **Peak usage varies**.
- Endpoints can have different peak windows, different multipliers/rates, or flat pricing. The popover lists each timed endpoint's schedule and current rates separately, plus the names/count of flat endpoints.
- An empty endpoint list (for example some alias model IDs) is treated as flat and hidden.
- The aggregate **Next window** is based on the union/intersection of listed endpoint schedules: when currently peak it shows the next span where no endpoint is peak (`Next all-off-peak window` for mixed states); when currently off-peak it shows the next span where any endpoint is peak (`Next peak window` if all endpoints align, otherwise `Next possible peak window`).
- Pinned-provider or routing-specific billing can differ from the listed-endpoint summary. Configure/pin a provider and consult its endpoint pricing when you need that exact rate.

### Timing and refresh cadence

The **status check** and the **catalog network fetch** are separate:

| What | When |
| --- | --- |
| Peak/off-peak status evaluation | **Once per minute, just after `:00`** on the host clock, plus immediately on model/session switches, composer focus, window focus/visibility, and manual refresh. This is local and uses the cached catalog — it does **not** fetch on every minute tick. |
| Catalog network refresh | Only when the selected model's cache entry is missing, **older than 10 minutes**, or a previous refresh failed and the **60-second retry gate** has passed. Due-checks run on the minute tick and the immediate events above, plus the **Refresh pricing** button and `/peak-usage`. |
| Healthy-catalog cadence | Roughly **every 10 minutes** per active cached model. Go has one global catalog entry; OpenRouter caches endpoint lists per selected model (up to 12 recent models). Other providers/models are not fetched. Concurrent requests are deduplicated. |
| Failure retry | At most once per **60 seconds** (on the next minute check or an immediate event). The pill stays **Peak usage unknown** until fresh data succeeds. |

There is no per-second polling loop. Because peak windows always start and end on minute boundaries, transitions (including the one-hour `Peak Usage Soon` threshold) are picked up on the first minute check at or after the boundary (~`:00`) even without a new prompt or session. The visible state and threshold are part of the UI signature, so the pill appears on time without per-second polling.

## Catalog failures and refresh behavior

- **No cache:** the pill shows **Peak usage unknown**; the tooltip and `/peak-usage` toast report the error.
- **Cached data available:** the pill still shows **Peak usage unknown**; cached status, next window, and OpenRouter endpoint breakdown appear separately under **Last known cached pricing**.
- **Retry in flight:** the previous failure remains indicated (and the pill stays unknown) until a request succeeds with fresh data.
- **Successful refresh:** restores the appropriate peak/possible/soon state, the **Peak Usage Soon** lead-hour state (otherwise hidden off-peak), or hides the pill for flat models.
- The parsed catalogs survive restarts in the plugin stores, so fresh cached data can render immediately on launch without a network request.

### Examples from the live catalogs

Informational snapshots only — read at runtime, not hardcoded. Endpoint counts and schedules can change:

| Provider / model | Live shape | Resulting OpenRouter state (example) |
| --- | --- | --- |
| OpenCode Go · DeepSeek V4.1 Flash / Flash Fast / V4 Pro | Mon–Fri 01:00–04:00 and 06:00–10:00 UTC, ×2 | Go states |
| OpenRouter · `minimax/minimax-m3.1-flash` | 11 endpoints: 1 timed (Minimax, daily 01:00–15:00 UTC, ×2) + 10 flat | `Peak usage possible` during 01:00–15:00; `Peak usage possible soon` in the hour before 01:00 |
| OpenRouter · `deepseek/deepseek-v4-pro-0813` | 19 endpoints: 3 timed with different schedules/rates (DeepSeek weekday 01:00–04:00 / 06:00–10:00 UTC; Alibaba daily 00:00–14:00 UTC windows) + 16 flat | `Peak usage possible` during overlapping peak periods; `Peak usage possible soon` when only some endpoints are about to enter peak |

Other Go and OpenRouter models with no time-based pricing hide the pill.

## Requirements

- OpenCode Desktop 2.6.6 or later (GUI plugin contract `1.22`; verified with Desktop 2.6.7), or OpenCode TUI 2.6.6 or later (verified with CLI `2.6.7` and `@opencode/plugin` `2.6.7`).
- The `network` capability for the Desktop GUI part, used only for public `GET` requests to the active provider's catalog or the selected OpenRouter model's endpoint list. The TUI part makes the same public `GET` requests using the host runtime's `fetch`. No credentials or user data are sent.
- The TUI part uses the host's Solid and OpenTUI modules (`@opentui/core`, `@opentui/solid`, `solid-js`); these are optional peer dependencies provided by OpenCode.
- The plugin source is TypeScript (`gui/init.ts`, `gui/shared/*.ts`, `tui/index.tsx`, `server.ts`), loaded directly by OpenCode without a build step. Bun is required only for development checks/tests.

## Files

```text
server.ts             minimal server entry so opencode.json loads the package and exposes the TUI part
AGENTS.md             contributor/agent invariants, architecture, verification workflow
gui/
├── plugin.toml       Desktop manifest: id peak-usage, contract 1.22, network, two stores
├── init.ts           Desktop host wiring: pill, popover/endpoint view, command, minute timer, events
├── shared/           host-free TypeScript modules shared by Desktop and TUI
│   ├── types.ts      shared catalog, schedule, cache, engine and presentation types
│   ├── engine.ts     cache/refresh/status engine
│   ├── present.ts    labels, titles, rates, windows, endpoint rows and detail lines
│   ├── catalog.ts    Go catalog + OpenRouter per-model endpoint parsing/cache validation, formatting
│   └── schedule.ts   Go multiplier rules, OpenRouter per-endpoint override rules, aggregation, next-window spans
├── icons/clock.svg   Pill icon
└── tsconfig.json     Host GUI type checking
tui/
├── index.tsx         TUI footer pill, pricing dialog, /peak-usage command, minute timer, storage/fetch wiring
└── tsconfig.json     TUI type checking
scripts/
├── check.ts          Manifest, export, version, store, icon, and TypeScript source checks
└── check-loaders.ts  Real temp Desktop GUI + TUI loader smoke tests
test/
├── catalog.test.ts   Go catalog and OpenRouter endpoint parsing, cache validation, URL formatting
├── schedule.test.ts  Go rules, OpenRouter endpoint rules/classification, next-window spans
├── gui.test.ts       Mocked Desktop host integration tests (timer alignment, fetch, unknown state, popovers, OpenRouter labels)
└── tui.test.ts       Mocked TUI host integration tests (footer pill, dialog, commands, storage, OpenRouter labels, cleanup)
README.md
LICENSE
package.json
tsconfig.json         Server entry and scripts type checking
```

There is no build step; OpenCode loads the TypeScript sources directly: Desktop loads `gui/init.ts`, the TUI loads `tui/index.tsx`, and `server.ts` is an empty server entry that lets an `opencode.json` plugin entry expose the TUI part. See `AGENTS.md` for the invariants contributors must preserve.

## Development

Requires Bun for the TypeScript checks, tests, and scripts (the published plugin does not require Bun at runtime).

```sh
npm install
npm run verify      # checks, typechecks, Bun unit/GUI tests, TUI test, temp GUI + TUI loader smoke tests
```

Run checks individually:

```sh
npm run check         # manifest/export/entry/TypeScript source checks
npm run typecheck     # GUI, TUI, test, server, and script TypeScript checks
npm test              # Bun unit + Desktop GUI integration tests (node:test under Bun)
npm run test:tui      # Bun TUI integration test (bun --conditions=browser)
npm run test:loaders  # real Desktop GUI + TUI loader checks in temporary instances
```

Load the local plugin in Desktop and inspect its contributions:

```sh
RUNE_DIRS_ROOT=/tmp/peak-usage-rune \
  timeout 20 opencode-desktop --plugin-dir "$PWD" --plugin-index
```

Use `--plugin-dir "$PWD"` on a normal launch to test it without editing your config.

To load an unpublished checkout permanently, add its absolute path to `plugins` in `~/.config/opencode/opencode.json(c)` instead of the npm package name:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/absolute/path/to/opencode-peak-usage"
  ]
}
```

OpenCode Desktop asks you to approve **Peak Usage** and its `network` capability the first time it loads the plugin. Approval is tied to a hash of the plugin folder, so editing files under `gui/` prompts for approval again. The TUI loads the package's TUI part from the same entry.

## Limitations

- Only OpenCode Go (`opencode-go`) and OpenRouter (`openrouter`) are covered. Other providers are intentionally hidden.
- OpenRouter endpoint classification treats every listed endpoint equally and is conservative about routing: it does not inspect account routing/privacy settings, provider pins, status, or availability, so actual billing may correspond to a subset of the endpoints summarized. See [OpenRouter endpoint assumptions](#openrouter-endpoint-assumptions).
- OpenRouter endpoint lists with an unsupported timed override are treated as unsupported rather than partially applied; the pill stays hidden and `/peak-usage` explains why.
- Peak is defined relative to the cheapest scheduled prices in each catalog/endpoint. Multipliers are normalised from prompt-token prices (falling back to other token prices when prompts tie), while displayed rates use the exact price vector for each window.
- The schedule is evaluated with the host clock (`System.Now()`) in UTC; popover times are shown in local time with the UTC range/instant in parentheses.
- The plugin reports the **current billing window for the selected model**; it does not recalculate past turns, split an in-flight request that crosses a boundary, or show the OpenRouter endpoint actually chosen for a past request. Actual request billing is still determined by the provider.
- Cost displays are token price rates per 1M tokens, not a recalculation of session spend.
- The off-peak cue is intentionally hidden outside the final hour before peak; `/peak-usage` still reports Off-peak status during that time.

## Privacy

Peak Usage does not require an account or API key and includes no analytics or telemetry. It evaluates pricing locally from public provider catalogs.

### Network requests

The plugin makes outbound HTTPS `GET` requests only to these public catalog URLs, and only when the selected model's provider is supported:

| Selected provider | Request |
| --- | --- |
| OpenCode Go (`opencode-go`) | `https://opencode.ai/inference/go/v1/models` |
| OpenRouter (`openrouter`) | `https://openrouter.ai/api/v1/models/{author}/{slug}/endpoints` |

- The OpenRouter path includes the selected model's public `author/slug` ID, with each segment URL-encoded. The Go URL is fixed and includes no model or account identifier.
- The plugin supplies no request body and no credentials, API keys, account identifiers, prompts, messages, file contents, or session identifiers. The only header it sets is `Accept: application/json`. As with any HTTPS request, the destination host and your network/proxy can see standard connection metadata such as your IP address, TLS details, and the requested URL.
- Requests are lazy and scoped to the active selection: only the selected model's provider catalog is fetched, when its cache is missing, older than 10 minutes, retrying after a failure, or explicitly refreshed with **Refresh pricing** / `/peak-usage`. Unsupported providers and unselected catalogs are not fetched. See [Timing and refresh cadence](#timing-and-refresh-cadence).

### Local storage

- Parsed catalogs are cached in the host's plugin storage under two stores: `catalog` (OpenCode Go) and `openrouterEndpoints` (OpenRouter). Cached records contain public pricing/schedule data and fetch timestamps: the Go catalog's models, token prices, and multipliers, and up to 12 recent OpenRouter models' endpoint provider names/tags, rates, and timed overrides. They contain no prompts, messages, credentials, account data, or usage records.
- The plugin reads the selected model's provider ID, model ID, and display name (and session model metadata in Desktop) solely to look up and display the right pricing. It does not read conversation text or provider credentials.
- Normal runs write no files outside those host-managed stores. The TUI has a test-only hook that writes a local marker file when `PEAK_USAGE_TUI_LOAD_MARKER` is explicitly set for `npm run test:loaders`; it sends nothing anywhere.
- Clearing the plugin's host-managed plugin storage removes the cached catalogs; the plugin keeps no other persistent copies. If a network request is blocked or fails, the plugin reports **Peak usage unknown** and keeps cached data labelled as last known cached pricing.

### Permissions

- The Desktop manifest (`gui/plugin.toml`) declares only the `network` capability and the two plugin stores, `catalog` and `openrouterEndpoints`. Desktop asks for approval on first load and when files under `gui/` change.
- The TUI part uses the host's model selector, plugin storage, `fetch`, UI slots, and keymap. `server.ts` is a loading stub with an empty `setup`; it registers no server hooks, tools, or commands.
- OpenCode and OpenRouter operate the destination services; their own privacy policies govern their handling of requests. Peak Usage adds no data collection of its own.

## License

MIT — see [LICENSE](LICENSE).
