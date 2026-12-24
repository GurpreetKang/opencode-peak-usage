// Peak Usage — OpenCode Desktop GUI plugin, contract 1.22.
//
// Adds one composer pill beside the ZDR indicator. For the selected model:
//   - Go: pill appears for time-priced models; off-peak is shown as a green
//     "Peak Usage Soon" pill only within 60 minutes of the next peak window.
//   - OpenRouter: endpoint-aware. Fetches the selected model's per-provider
//     endpoints, evaluates each endpoint's own time windows/rates, and uses
//     definite labels only when every endpoint agrees; otherwise "possible"
//     wording is used.
//   - A failed refresh shows "Peak usage unknown" and labels cached details.
//
// Catalog sources:
//   - Go: https://opencode.ai/inference/go/v1/models (cost.multipliers)
//   - OpenRouter: https://openrouter.ai/api/v1/models/{author}/{slug}/endpoints
//     (per-provider pricing.overrides with utc_start/utc_end/utc_days)
//
// No peak pricing data is hardcoded. Each provider cache is persistent and
// refreshed lazily with a 10-minute TTL and 60-second failure retry gate.

"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const schedule = require("./schedule");
const {
  CACHE_VERSION,
  GO_CATALOG_URL,
  GO_PROVIDER_ID,
  OPENROUTER_PROVIDER_ID,
  findGoModel,
  formatFactor,
  formatRemaining,
  formatUsd,
  normalizeCachedCatalog,
  normalizeOpenRouterEndpointCache,
  openRouterEndpointsUrl,
  parseGoCatalog,
  parseOpenRouterEndpointCatalog,
} = require("./catalog");

const ICON = "peak-usage:clock";
const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_RETRY_MS = 60_000;
const MINUTE_MS = 60_000;
/** Show the green off-peak pill only when the next peak starts this soon. */
const OFFPEAK_LEAD_MS = 60 * 60_000;
/** Wake a hair after :00 so the new minute has definitely started. */
const MINUTE_GUARD_MS = 20;
const OPENROUTER_CACHE_MODELS = 12;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * @typedef {{ providerId: string, modelId: string, name: string }} ResolvedModel
 * @typedef {{ providerName: string, tag: string, price: any, rule: any, state: any }} EvaluatedEndpoint
 * @typedef {{ kind: "go", providerId: string, label: string, storeName: string, timeoutSec: number }
 *   | { kind: "openrouter", providerId: string, label: string, storeName: string, timeoutSec: number }} SourceDef
 * @typedef {{ data: any, fetchedAt: number, lastAttemptAt: number, fetching: boolean, inflight: Promise<boolean> | null, lastError: string, compiled: any, ruleCache: Map<string, any> }} CacheEntry
 * @typedef {SourceDef & { store: any, entries: Map<string, CacheEntry> }} Source
 * @typedef {{ kind: "no-model" }
 *   | { kind: "unsupported-provider", model: ResolvedModel }
 *   | { kind: "no-catalog", model: ResolvedModel, source: Source, cacheEntry: CacheEntry }
 *   | { kind: "unknown", model: ResolvedModel, source: Source, cacheEntry: CacheEntry, cached: ModelStatus }
 *   | { kind: "unknown-model", model: ResolvedModel, source: Source, cacheEntry: CacheEntry }
 *   | { kind: "flat", model: ResolvedModel, source: Source, cacheEntry: CacheEntry, modelEntry?: any, rule?: any }
 *   | { kind: "unsupported", model: ResolvedModel, source: Source, cacheEntry: CacheEntry, rule: { reason: string } }
 *   | { kind: "scheduled", model: ResolvedModel, source: Source, cacheEntry: CacheEntry, modelEntry: any, rule: any, state: any }
 *   | { kind: "openrouter", model: ResolvedModel, source: Source, cacheEntry: CacheEntry, plan: any }} ModelStatus
 */

/** @type {SourceDef[]} */
const SOURCE_DEFS = [
  {
    kind: "go",
    providerId: GO_PROVIDER_ID,
    label: "OpenCode Go",
    storeName: "catalog",
    timeoutSec: 10,
  },
  {
    kind: "openrouter",
    providerId: OPENROUTER_PROVIDER_ID,
    label: "OpenRouter",
    storeName: "openrouterEndpoints",
    timeoutSec: 15,
  },
];

module.exports = plugin.defineWindow((ctx) => {
  const Composer = ctx.GetService("Composer");
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Models = ctx.GetService("Models");
  const App = ctx.GetService("App");
  const Http = ctx.GetService("Http");
  const Store = ctx.GetService("Store");
  const I18n = ctx.GetService("I18n");
  const System = ctx.GetService("System");
  const Toast = ctx.GetService("Toast");
  const Popover = ctx.GetService("Popover");
  const changed = ctx.CreateSignal();

  /** @param {any} handle */
  function safeStoreGet(handle) {
    try {
      return handle.Get();
    } catch {
      return null;
    }
  }

  /** @returns {CacheEntry} */
  function newCacheEntry() {
    return {
      data: null,
      fetchedAt: 0,
      lastAttemptAt: 0,
      fetching: false,
      inflight: null,
      lastError: "",
      compiled: null,
      ruleCache: new Map(),
    };
  }

  /** @type {Source[]} */
  const sources = SOURCE_DEFS.map((def) => {
    const store = Store.Value(def.storeName, /** @type {any} */ (null));
    const source = { ...def, store, entries: new Map() };
    const saved = safeStoreGet(store);
    if (def.kind === "go") {
      const catalog = normalizeCachedCatalog(saved);
      if (catalog) {
        const entry = newCacheEntry();
        entry.data = catalog;
        entry.fetchedAt = catalog.fetchedAt;
        source.entries.set("", entry);
      }
    } else {
      const cache = normalizeOpenRouterEndpointCache(saved);
      if (cache) {
        for (const [modelId, item] of Object.entries(cache.models)) {
          const data = { id: item.id, name: item.name, timed: item.timed, flat: item.flat };
          const entry = newCacheEntry();
          entry.data = data;
          entry.fetchedAt = item.fetchedAt;
          entry.compiled = schedule.compileOpenRouterEndpoints(data);
          source.entries.set(modelId, entry);
        }
      }
    }
    return /** @type {Source} */ (source);
  });
  /** @type {Map<string, Source>} */
  const sourceByProvider = new Map(sources.map((source) => [source.providerId, source]));
  let lastSignature = "";
  let disposed = false;

  function nowMs() {
    try {
      const value = System.Now();
      if (typeof value === "number" && Number.isFinite(value)) return value;
    } catch {}
    return Date.now();
  }

  /** @param {number} ms */
  function formatLocal(ms) {
    try {
      return I18n.Date(ms, "monthDayTime");
    } catch {
      return new Date(ms).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    }
  }

  /** @param {number} ms */
  function formatUtc(ms) {
    const date = new Date(ms);
    const hours = String(date.getUTCHours()).padStart(2, "0");
    const minutes = String(date.getUTCMinutes()).padStart(2, "0");
    return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()} ${hours}:${minutes} UTC`;
  }

  /** @param {number} ms */
  function utcClock(ms) {
    const date = new Date(ms);
    return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  }

  /**
   * @param {number} start
   * @param {number} end
   */
  function formatUtcRange(start, end) {
    const from = new Date(start);
    const to = new Date(end);
    const fromDay = `${MONTHS[from.getUTCMonth()]} ${from.getUTCDate()}`;
    const toDay = `${MONTHS[to.getUTCMonth()]} ${to.getUTCDate()}`;
    if (
      from.getUTCFullYear() === to.getUTCFullYear() &&
      from.getUTCMonth() === to.getUTCMonth() &&
      from.getUTCDate() === to.getUTCDate()
    ) {
      return `${fromDay}, ${utcClock(start)}–${utcClock(end)} UTC`;
    }
    return `${fromDay}, ${utcClock(start)} – ${toDay}, ${utcClock(end)} UTC`;
  }

  /**
   * @param {number} start
   * @param {number} end
   */
  function formatLocalRange(start, end) {
    const from = new Date(start);
    const to = new Date(end);
    const sameDay =
      from.getFullYear() === to.getFullYear() &&
      from.getMonth() === to.getMonth() &&
      from.getDate() === to.getDate();
    if (sameDay) {
      try {
        return `${formatLocal(start)} – ${I18n.Date(end, "time")}`;
      } catch {}
    }
    return `${formatLocal(start)} – ${formatLocal(end)}`;
  }

  /** @param {any} info */
  function displayName(info) {
    const model = info.model;
    if (model.name && model.name !== model.modelId) return model.name;
    if (info.modelEntry && info.modelEntry.name) return info.modelEntry.name;
    if (info.source && info.source.kind === "openrouter" && info.cacheEntry && info.cacheEntry.data && info.cacheEntry.data.name) {
      return info.cacheEntry.data.name;
    }
    return model.modelId;
  }

  /**
   * Resolve the model shown for this pill. The composer is live truth; session
   * records are the fallback while a model pick is still being committed.
   * @param {string} [sessionId]
   * @returns {ResolvedModel | null}
   */
  function resolveModel(sessionId) {
    let providerId = "";
    let modelId = "";
    let name = "";

    try {
      const model = Composer.Model();
      if (model && model.providerId && model.modelId) {
        providerId = model.providerId;
        modelId = model.modelId;
        name = model.name || "";
      }
    } catch {}

    if (!providerId && sessionId) {
      try {
        const session = Sessions.Get(sessionId);
        if (session && session.providerId && session.modelId) {
          providerId = session.providerId;
          modelId = session.modelId;
        }
      } catch {}
    }

    if (!providerId) {
      try {
        const routed = Sessions.Routed();
        if (routed && routed.providerId && routed.modelId) {
          providerId = routed.providerId;
          modelId = routed.modelId;
        }
      } catch {}
    }

    if (!providerId || !modelId) return null;
    if (!name) {
      try {
        name = Models.Get(providerId, modelId).modelName || modelId;
      } catch {
        name = modelId;
      }
    }
    return { providerId, modelId, name };
  }

  /** @param {Source} source @param {ResolvedModel} model */
  function cacheKeyFor(source, model) {
    if (source.kind === "go") return "";
    // OpenCode may prefix the provider id ("openrouter/openai/gpt-6"); the
    // OpenRouter model id itself is "author/slug". Strip the provider prefix
    // only when a slug remains, so models authored by "openrouter" itself
    // (e.g. "openrouter/auto") keep their full author/slug id.
    const prefix = `${OPENROUTER_PROVIDER_ID}/`;
    const rest = model.modelId.startsWith(prefix) ? model.modelId.slice(prefix.length) : model.modelId;
    return rest.includes("/") ? rest : model.modelId;
  }

  /** @param {Source} source @param {string} key @returns {CacheEntry} */
  function cacheEntryFor(source, key) {
    let entry = source.entries.get(key);
    if (!entry) {
      entry = newCacheEntry();
      source.entries.set(key, entry);
    }
    return entry;
  }

  /** @param {CacheEntry} entry @param {any} modelEntry */
  function goRuleFor(entry, modelEntry) {
    let rule = entry.ruleCache.get(modelEntry.id);
    if (!rule) {
      rule = schedule.buildRule(modelEntry.multipliers);
      entry.ruleCache.set(modelEntry.id, rule);
    }
    return rule;
  }

  /**
   * @param {Source} source
   * @param {ResolvedModel} model
   * @param {CacheEntry} cacheEntry
   * @param {number} now
   * @returns {ModelStatus}
   */
  function catalogStatusForModel(source, model, cacheEntry, now) {
    if (!cacheEntry.data) return { kind: "no-catalog", model, source, cacheEntry };

    if (source.kind === "go") {
      const modelEntry = findGoModel(cacheEntry.data, model.modelId);
      if (!modelEntry) return { kind: "unknown-model", model, source, cacheEntry };
      const rule = goRuleFor(cacheEntry, modelEntry);
      if (rule.status !== "ok") return { kind: "unsupported", model, source, cacheEntry, rule };
      if (!schedule.hasPeakWindows(rule)) return { kind: "flat", model, source, cacheEntry, modelEntry, rule };
      return {
        kind: "scheduled",
        model,
        source,
        cacheEntry,
        modelEntry,
        rule,
        state: schedule.evaluate(rule, now),
      };
    }

    if (!cacheEntry.compiled) {
      cacheEntry.compiled = schedule.compileOpenRouterEndpoints(cacheEntry.data);
    }
    if (cacheEntry.compiled.status !== "ok") {
      return {
        kind: "unsupported",
        model,
        source,
        cacheEntry,
        rule: { reason: cacheEntry.compiled.reason || "OpenRouter endpoint data is unsupported." },
      };
    }
    const plan = schedule.classifyOpenRouterEndpoints(cacheEntry.compiled, now, OFFPEAK_LEAD_MS);
    if (plan.status !== "ok") {
      return {
        kind: "unsupported",
        model,
        source,
        cacheEntry,
        rule: { reason: plan.reason || "OpenRouter endpoint data is unsupported." },
      };
    }
    if (plan.kind === "flat") return { kind: "flat", model, source, cacheEntry };
    return { kind: "openrouter", model, source, cacheEntry, plan };
  }

  /**
   * @param {ResolvedModel} model
   * @param {number} now
   * @returns {ModelStatus}
   */
  function statusForModel(model, now) {
    const source = sourceByProvider.get(model.providerId);
    if (!source) return { kind: "unsupported-provider", model };
    const cacheEntry = cacheEntryFor(source, cacheKeyFor(source, model));
    const cached = catalogStatusForModel(source, model, cacheEntry, now);
    // A failed refresh must never be presented as a current verdict. Keep the
    // cached result alongside it for the detail popover.
    if (cacheEntry.lastError) return { kind: "unknown", model, source, cacheEntry, cached };
    return cached;
  }

  /**
   * @param {string} [sessionId]
   * @param {number} [now]
   * @returns {ModelStatus}
   */
  function currentStatus(sessionId, now = nowMs()) {
    const model = resolveModel(sessionId);
    if (!model) return { kind: "no-model" };
    return statusForModel(model, now);
  }

  /** @param {any} info @param {number} now */
  function nextChangeText(info, now) {
    const next = info.state.next;
    if (!next) return "No schedule change is listed for this model.";
    const relative = formatRemaining(next.at - now);
    const when = `${formatLocal(next.at)} (${formatUtc(next.at)})`;
    if (next.kind === "peak-end") return `Peak pricing ends in ${relative} — ${when}.`;
    if (next.kind === "peak-start") return `Peak pricing starts in ${relative} — ${when}.`;
    return `Rate changes from ${formatFactor(next.fromFactor)} to ${formatFactor(next.factor)} in ${relative} — ${when}.`;
  }

  /**
   * @param {number} start
   * @param {number} end
   */
  function windowRangeText(start, end) {
    return `${formatLocalRange(start, end)} (${formatUtcRange(start, end)})`;
  }

  /**
   * @param {{ start: number, end: number, peak: boolean }} window
   * @param {number} now
   * @param {string} label
   */
  function windowNodes(window, now, label) {
    if (!window) return [];
    const starts = formatRemaining(window.start - now);
    const lasts = formatRemaining(window.end - window.start);
    return [
      ui.text("Next window", {
        key: "next-window-heading",
        size: 11,
        weight: "semibold",
        color: "text-weak",
      }),
      ui.text(`${label} · starts in ${starts} · lasts ${lasts}`, {
        key: "next-window-summary",
        size: 12,
        wrap: true,
      }),
      ui.text(windowRangeText(window.start, window.end), {
        key: "next-window-range",
        size: 12,
        color: "text-weak",
        wrap: true,
      }),
    ];
  }

  /**
   * @param {{ start: number, end: number, peak: boolean }} window
   * @param {number} now
   * @param {string} label
   */
  function windowToastText(window, now, label) {
    return `${label} starts in ${formatRemaining(window.start - now)} and lasts ${formatRemaining(window.end - window.start)} — ${windowRangeText(window.start, window.end)}.`;
  }

  /**
   * Full next opposite-state window for the Go popover.
   * @param {any} info
   * @param {number} now
   */
  function nextWindowNodes(info, now) {
    const window = schedule.nextOppositeWindow(info.rule, now);
    if (!window) return [];
    return windowNodes(window, now, window.peak ? "Next peak window" : "Next off-peak window");
  }

  /**
   * @param {any} info
   * @param {number} now
   */
  function nextChangeToastText(info, now) {
    return nextChangeText(info, now);
  }

  // ---- OpenRouter endpoint-aware presentation ------------------------------

  /** @param {any} plan */
  function openRouterStateText(plan) {
    if (plan.kind === "all-peak-same") return `Peak usage ${formatFactor(plan.factor)}`;
    if (plan.kind === "all-peak-varies") return "Peak usage varies";
    if (plan.kind === "mixed") return "Peak usage possible";
    return "Off-peak";
  }

  /** @param {any} plan */
  function openRouterStateDetail(plan) {
    const peakCount = plan.timed.filter((/** @type {any} */ ep) => ep.state.peak).length;
    if (plan.kind === "all-peak-same") {
      return `All ${plan.total} listed endpoints are currently in peak windows (${formatFactor(plan.factor)} the off-peak rates).`;
    }
    if (plan.kind === "all-peak-varies") {
      return `All ${plan.total} listed endpoints are currently in peak windows, with different peak multipliers (${plan.factors.map(formatFactor).join(", ")}).`;
    }
    if (plan.kind === "mixed") {
      return `${peakCount} of ${plan.total} listed endpoints are in peak windows; the rest are off-peak or flat. Actual billing depends on OpenRouter routing.`;
    }
    if (plan.kind === "soon") {
      return `No listed endpoint is in peak now; all ${plan.timedCount} timed endpoints enter peak at the same time within the next hour.`;
    }
    if (plan.kind === "possible-soon") {
      return "No listed endpoint is in peak now, but at least one enters a peak window within the next hour while other endpoints are off-peak or flat.";
    }
    if (plan.flat.length > 0) {
      return `No listed timed endpoint is in a peak window; ${plan.flat.length} of ${plan.total} endpoints are flat.`;
    }
    return "No listed endpoint is currently in a peak window.";
  }

  /** @param {any} plan */
  function openRouterWindowHeading(plan) {
    if (!plan.nextWindow) return "Next window";
    if (plan.anyPeakNow) {
      return plan.kind === "mixed" ? "Next all-off-peak window" : "Next off-peak window";
    }
    return plan.alignedNext ? "Next peak window" : "Next possible peak window";
  }

  /** @param {any} plan @param {number} now */
  function openRouterWindowNodes(plan, now) {
    if (!plan.nextWindow) return [];
    return windowNodes(plan.nextWindow, now, openRouterWindowHeading(plan));
  }

  /** @param {any} plan @param {number} now */
  function openRouterWindowToast(plan, now) {
    if (!plan.nextWindow) return "";
    const heading = openRouterWindowHeading(plan);
    return ` ${windowToastText(plan.nextWindow, now, heading)}`;
  }

  /** @param {EvaluatedEndpoint} endpoint */
  function endpointCurrentPrice(endpoint) {
    const levels = endpoint.rule.pricesByFactor || {};
    const key = String(endpoint.state.factor);
    return levels[key] || levels[endpoint.state.peak ? String(endpoint.rule.maxFactor) : "1"] || endpoint.price;
  }

  /** @param {any} plan */
  function openRouterEndpointNodes(plan) {
    /** @type {any[]} */
    const nodes = [];
    if (plan.timed.length > 0) {
      nodes.push(
        ui.text("Timed endpoints", {
          key: "endpoints-heading",
          size: 11,
          weight: "semibold",
          color: "text-weak",
        }),
      );
      for (let index = 0; index < plan.timed.length; index++) {
        const endpoint = /** @type {EvaluatedEndpoint} */ (plan.timed[index]);
        const redundantTag = endpoint.tag.toLowerCase() === endpoint.providerName.toLowerCase();
        const tag = endpoint.tag && !redundantTag ? ` · ${endpoint.tag}` : "";
        const status = endpoint.state.peak
          ? `Peak ${formatFactor(endpoint.state.factor)} now`
          : "Off-peak now";
        nodes.push(
          ui.text(`${endpoint.providerName}${tag} — ${status}`, {
            key: `endpoint-${index}-state`,
            size: 12,
            wrap: true,
          }),
          ui.text(rateLine("Now", endpointCurrentPrice(endpoint)), {
            key: `endpoint-${index}-rates`,
            size: 11,
            color: "text-weak",
            wrap: true,
          }),
          ui.text(`Peak windows: ${schedule.formatWindows(endpoint.rule)}`, {
            key: `endpoint-${index}-windows`,
            size: 11,
            color: "text-weak",
            wrap: true,
          }),
        );
      }
    }
    if (plan.flat.length > 0) {
      const names = Array.from(new Set(plan.flat.map((/** @type {any} */ item) => item.providerName)));
      nodes.push(
        ui.text(`Flat endpoints (${plan.flat.length})${names.length ? `: ${names.join(", ")}` : ""}`, {
          key: "flat-endpoints",
          size: 11,
          color: "text-weak",
          wrap: true,
        }),
      );
    }
    return nodes;
  }

  /** @param {any} info @param {number} now */
  function openRouterTitleFor(info, now) {
    const plan = info.plan;
    let text = `${displayName(info)}: ${openRouterStateText(plan)} on OpenRouter. ${openRouterStateDetail(plan)}`;
    if (plan.nextWindow) {
      text += ` ${openRouterWindowHeading(plan)} starts in ${formatRemaining(plan.nextWindow.start - now)} (${formatUtc(plan.nextWindow.start)}).`;
    }
    return text;
  }

  /** @param {any} info */
  function titleFor(info) {
    const now = nowMs();
    const name = displayName(info);
    const state = info.state;
    let text = state.peak
      ? `${name} is currently billed at peak rates (${formatFactor(state.factor)} the off-peak prices).`
      : `${name} is currently billed at off-peak rates.`;
    const next = state.next;
    if (next) {
      const relative = formatRemaining(next.at - now);
      const utc = formatUtc(next.at);
      if (next.kind === "peak-end") text += ` Peak pricing ends in ${relative} (${utc}).`;
      else if (next.kind === "peak-start") text += ` Peak pricing starts in ${relative} (${utc}).`;
      else text += ` The multiplier changes to ${formatFactor(next.factor)} in ${relative} (${utc}).`;
    }
    return text;
  }

  /** @param {any} info */
  function unknownTitleFor(info) {
    const name = displayName(info);
    const source = info.source;
    const entry = info.cacheEntry;
    let text = `${name} peak pricing is unknown because the ${source.label} catalog could not be refreshed: ${entry.lastError}.`;
    if (info.cached.kind === "scheduled") {
      const cached = info.cached;
      text += ` Last known cached status: ${cached.state.peak ? `peak usage ${formatFactor(cached.state.factor)}` : "off-peak"}.`;
    } else if (info.cached.kind === "openrouter") {
      text += ` Last known cached status: ${openRouterStateText(info.cached.plan)}.`;
    } else if (entry.data) {
      text += " Showing the last known catalog, but it may be stale.";
    }
    return text;
  }

  /**
   * @param {any} price
   * @param {number} factor
   */
  function scaledPrice(price, factor) {
    return {
      input: price.input * factor,
      output: price.output * factor,
      cacheRead: price.cacheRead * factor,
      cacheWrite: price.cacheWrite * factor,
    };
  }

  /** @param {any} info */
  function pricesFor(info) {
    const offpeak = info.modelEntry.price;
    return {
      offpeak,
      peak: scaledPrice(offpeak, info.rule.maxFactor),
      current: scaledPrice(offpeak, info.state.factor),
    };
  }

  /**
   * @param {string} label
   * @param {any} price
   */
  function rateLine(label, price) {
    const parts = [
      `Input ${formatUsd(price.input)}`,
      `Cached input ${formatUsd(price.cacheRead)}`,
      `Output ${formatUsd(price.output)}`,
    ];
    if (price.cacheWrite > 0) parts.push(`Cache write ${formatUsd(price.cacheWrite)}`);
    return `${label}: ${parts.join(" · ")} per 1M tokens`;
  }

  /** @param {CacheEntry} entry */
  function freshnessText(entry) {
    if (!entry.fetchedAt) return "";
    const age = Math.max(0, nowMs() - entry.fetchedAt);
    if (age < 60_000) return "checked just now";
    const minutes = Math.floor(age / 60_000);
    if (minutes < 60) return `checked ${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    return `checked ${hours}h ${minutes % 60}m ago`;
  }

  /** @param {any} info */
  function popoverHeader(info) {
    return [
      ui.text(`${info.source.label} pricing`, {
        key: "heading",
        size: 15,
        weight: "semibold",
      }),
      ui.text(`${displayName(info)} · ${info.model.providerId}/${info.model.modelId}`, {
        key: "model",
        size: 12,
        color: "text-weak",
        wrap: true,
      }),
    ];
  }

  /** @param {any} info */
  function sourceNotes(info) {
    /** @type {any[]} */
    const nodes = [];
    const source = info.source;
    const entry = info.cacheEntry;
    if (!source || !entry) return nodes;
    if (entry.data) {
      nodes.push(
        ui.text(`Source: ${source.label} ${source.kind === "openrouter" ? "endpoint catalog" : "model catalog"} · ${freshnessText(entry)}`, {
          key: "source",
          size: 11,
          color: "text-weak",
          wrap: true,
        }),
      );
    }
    if (entry.fetching) {
      nodes.push(
        ui.text("Refreshing pricing…", {
          key: "refreshing",
          size: 11,
          color: "text-weak",
          wrap: true,
        }),
      );
    }
    if (entry.lastError) {
      nodes.push(
        ui.text(`Refresh failed: ${entry.lastError}${entry.data ? " Showing the last known catalog." : ""}`, {
          key: "error",
          size: 11,
          color: "status-danger",
          wrap: true,
        }),
      );
    }
    return nodes;
  }

  /**
   * @param {any} view
   * @param {any} info
   */
  function popoverActions(view, info) {
    return ui.row({ key: "actions", gap: 8, align: "center" }, [
      ui.button({
        key: "refresh",
        text: "Refresh pricing",
        icon: "refresh",
        size: "normal",
        variant: "ghost",
        onPress: view.Handler(() => {
          try {
            Popover.Close();
          } catch {}
          if (info && info.source && info.model) void refreshEntry(info.source, info.model);
        }),
      }),
    ]);
  }

  /**
   * @param {any} view
   * @param {any} info
   */
  function scheduledPopover(view, info) {
    const now = nowMs();
    const state = info.state;
    const peak = state.peak;
    const prices = pricesFor(info);
    const source = info.source;
    /** @type {any[]} */
    const children = popoverHeader(info);

    const detail = peak
      ? `Requests now use peak token prices (${formatFactor(state.factor)} the off-peak rates) against your Go usage allowance.`
      : "Requests now use the off-peak token prices. Bring your next prompt in before peak pricing starts to avoid the higher rate.";

    children.push(
      ui.text("Current billing", {
        key: "billing-heading",
        size: 11,
        weight: "semibold",
        color: "text-weak",
      }),
      ui.text(peak ? `Peak usage ${formatFactor(state.factor)}` : "Off-peak", {
        key: "billing",
        size: 15,
        weight: "semibold",
        color: peak ? "status-warning" : "status-success",
      }),
      ui.text(detail, { key: "billing-detail", size: 13, wrap: true }),
      ...nextWindowNodes(info, now),
      ui.text("Rates per 1M tokens", {
        key: "rates-heading",
        size: 11,
        weight: "semibold",
        color: "text-weak",
      }),
      ui.text(rateLine("Off-peak", prices.offpeak), {
        key: "rates-offpeak",
        size: 12,
        wrap: true,
      }),
      ui.text(rateLine(`Peak ${formatFactor(info.rule.maxFactor)}`, prices.peak), {
        key: "rates-peak",
        size: 12,
        wrap: true,
      }),
      ui.text("Schedule", {
        key: "schedule-heading",
        size: 11,
        weight: "semibold",
        color: "text-weak",
      }),
      ui.text(`Peak windows: ${schedule.formatWindows(info.rule)}`, {
        key: "schedule",
        size: 12,
        wrap: true,
      }),
    );

    for (const node of sourceNotes(info)) children.push(node);
    children.push(popoverActions(view, info));
    return ui.col({ gap: 8, w: "full", pad: 10 }, children);
  }

  /**
   * @param {any} view
   * @param {any} info
   */
  function openRouterPopover(view, info) {
    const now = nowMs();
    const plan = info.plan;
    const stateText = openRouterStateText(plan);
    const peakish = stateText !== "Off-peak";
    /** @type {any[]} */
    const children = popoverHeader(info);
    children.push(
      ui.text("Current billing", {
        key: "billing-heading",
        size: 11,
        weight: "semibold",
        color: "text-weak",
      }),
      ui.text(stateText, {
        key: "billing",
        size: 15,
        weight: "semibold",
        color: peakish ? "status-warning" : "status-success",
      }),
      ui.text(openRouterStateDetail(plan), { key: "billing-detail", size: 13, wrap: true }),
      ...openRouterWindowNodes(plan, now),
      ...openRouterEndpointNodes(plan),
      ui.text("OpenRouter routing decides which listed endpoint bills each request; pinned or routing preferences can narrow the eligible set.", {
        key: "openrouter-note",
        size: 11,
        color: "text-weak",
        wrap: true,
      }),
    );
    for (const node of sourceNotes(info)) children.push(node);
    children.push(popoverActions(view, info));
    return ui.col({ gap: 8, w: "full", pad: 10 }, children);
  }

  /**
   * @param {any} view
   * @param {any} info
   */
  function unavailablePopover(view, info) {
    /** @type {string[]} */
    const lines = [];
    if (info.kind === "no-model") lines.push("No model is selected in this composer.");
    else if (info.kind === "unsupported-provider") {
      lines.push("The selected model is not an OpenCode Go or OpenRouter model.");
    } else if (info.kind === "no-catalog") {
      lines.push(`The ${info.source.label} pricing catalog has not loaded yet.`);
    } else if (info.kind === "unknown-model") {
      lines.push(`${displayName(info)} is not listed in the current OpenCode Go pricing catalog.`);
    } else if (info.kind === "flat") {
      lines.push(
        info.source.kind === "openrouter"
          ? `${displayName(info)} has no time-based peak/off-peak pricing across its listed OpenRouter endpoints.`
          : `${displayName(info)} has a flat Go price with no peak/off-peak windows.`,
      );
    } else if (info.kind === "unsupported") {
      lines.push(`${displayName(info)} has ${info.source.label} pricing rules this plugin cannot evaluate: ${info.rule.reason}`);
    }

    /** @type {any[]} */
    const children = [
      ui.text(info.source ? `${info.source.label} pricing` : "Peak Usage", {
        key: "heading",
        size: 15,
        weight: "semibold",
      }),
    ];
    if (info.model) {
      children.push(
        ui.text(`${info.model.providerId}/${info.model.modelId}`, {
          key: "model",
          size: 12,
          color: "text-weak",
          wrap: true,
        }),
      );
    }
    lines.forEach((line, index) => {
      children.push(ui.text(line, { key: `line-${index}`, size: 13, wrap: true }));
    });
    for (const node of sourceNotes(info)) children.push(node);
    children.push(popoverActions(view, info));
    return ui.col({ gap: 8, w: "full", pad: 10 }, children);
  }

  /**
   * @param {any} view
   * @param {any} info
   */
  function unknownPopover(view, info) {
    const source = info.source;
    const cached = info.cached;
    const entry = info.cacheEntry;
    const now = nowMs();
    /** @type {any[]} */
    const children = popoverHeader(info);
    children.push(
      ui.text("Current billing", {
        key: "billing-heading",
        size: 11,
        weight: "semibold",
        color: "text-weak",
      }),
      ui.text("Peak usage unknown", {
        key: "billing",
        size: 15,
        weight: "semibold",
        color: "status-warning",
      }),
      ui.text(
        `The ${source.label} pricing catalog could not be refreshed: ${entry.lastError}. A current peak or off-peak verdict is not available.`,
        { key: "billing-detail", size: 13, wrap: true },
      ),
    );

    if (cached.kind === "scheduled") {
      const prices = pricesFor(cached);
      children.push(
        ui.text("Last known cached pricing", {
          key: "cached-heading",
          size: 11,
          weight: "semibold",
          color: "text-weak",
        }),
        ui.text(cached.state.peak ? `Peak usage ${formatFactor(cached.state.factor)}` : "Off-peak", {
          key: "cached-status",
          size: 12,
          wrap: true,
        }),
        ...nextWindowNodes(cached, now),
        ui.text(rateLine("Off-peak", prices.offpeak), {
          key: "rates-offpeak",
          size: 12,
          wrap: true,
        }),
        ui.text(rateLine(`Peak ${formatFactor(cached.rule.maxFactor)}`, prices.peak), {
          key: "rates-peak",
          size: 12,
          wrap: true,
        }),
        ui.text(`Peak windows: ${schedule.formatWindows(cached.rule)}`, {
          key: "schedule",
          size: 12,
          wrap: true,
        }),
      );
    } else if (cached.kind === "openrouter") {
      children.push(
        ui.text("Last known cached pricing", {
          key: "cached-heading",
          size: 11,
          weight: "semibold",
          color: "text-weak",
        }),
        ui.text(openRouterStateText(cached.plan), {
          key: "cached-status",
          size: 12,
          wrap: true,
        }),
        ...openRouterWindowNodes(cached.plan, now),
        ...openRouterEndpointNodes(cached.plan),
      );
    } else if (cached.kind === "flat") {
      children.push(
        ui.text("Last known catalog data had no time-based peak/off-peak pricing for this model.", {
          key: "cached-flat",
          size: 12,
          wrap: true,
        }),
      );
    } else if (cached.kind === "unknown-model") {
      children.push(
        ui.text("The last known Go catalog did not list this model.", {
          key: "cached-unknown",
          size: 12,
          wrap: true,
        }),
      );
    } else if (cached.kind === "unsupported") {
      children.push(
        ui.text(`The last known catalog had rules this plugin cannot evaluate: ${cached.rule.reason}`, {
          key: "cached-unsupported",
          size: 12,
          wrap: true,
        }),
      );
    }

    for (const node of sourceNotes(info)) children.push(node);
    children.push(popoverActions(view, info));
    return ui.col({ gap: 8, w: "full", pad: 10 }, children);
  }

  /**
   * Off-peak is a quiet cue: show the green pill only when the next peak
   * window begins within an hour. Further out, keep the pill hidden.
   * @param {any} info
   * @param {number} now
   */
  function isOffpeakPillVisible(info, now) {
    if (info.kind !== "scheduled" || info.state.peak) return false;
    const nextPeak = schedule.nextOppositeWindow(info.rule, now);
    if (!nextPeak || !nextPeak.peak) return false;
    const remaining = nextPeak.start - now;
    return remaining >= 0 && remaining <= OFFPEAK_LEAD_MS;
  }

  function buildSignature() {
    const now = nowMs();
    const info = currentStatus(undefined, now);
    /** @type {string} */
    let stateKey = info.kind;
    if (info.kind === "scheduled") {
      const next = info.state.next;
      const visible = info.state.peak || isOffpeakPillVisible(info, now);
      stateKey = `scheduled:${info.state.peak ? "peak" : "off"}:${info.state.factor}:${next ? `${next.at}:${next.factor}:${next.kind}` : ""}:${visible ? "shown" : "hidden"}`;
    } else if (info.kind === "openrouter") {
      const plan = info.plan;
      const timedKey = plan.timed
        .map((/** @type {any} */ ep) => `${ep.tag}:${ep.state.peak ? "p" : "o"}:${ep.state.factor}`)
        .join(",");
      const next = plan.nextWindow;
      stateKey = `openrouter:${plan.kind}:${plan.factor || ""}:${plan.factors.join(",")}:${next ? `${next.start}:${next.end}:${next.peak}` : ""}:${timedKey}:${plan.flat.length}`;
    }
    const model = "model" in info ? info.model : null;
    const modelKey = model ? `${model.providerId}/${model.modelId}:${model.name}` : "";
    const source = "source" in info ? info.source : null;
    const cacheEntry = "cacheEntry" in info ? info.cacheEntry : null;
    const sourceKey = source
      ? `${source.kind}:${cacheEntry && cacheEntry.data ? cacheEntry.fetchedAt : 0}:${cacheEntry && cacheEntry.fetching ? 1 : 0}:${cacheEntry ? cacheEntry.lastError : ""}`
      : "";
    return [modelKey, stateKey, sourceKey].join("|");
  }

  function invalidate() {
    if (disposed) return;
    lastSignature = buildSignature();
    changed.Fire();
  }

  function syncView() {
    if (disposed) return;
    if (buildSignature() !== lastSignature) invalidate();
  }

  /**
   * @param {Source} source
   * @param {string} key
   * @param {CacheEntry} entry
   * @param {number} now
   */
  function shouldRefresh(source, key, entry, now) {
    if (entry.fetching) return false;
    const stale =
      !entry.data ||
      entry.lastError !== "" ||
      now < entry.fetchedAt ||
      now - entry.fetchedAt >= CATALOG_TTL_MS;
    if (!stale) return false;
    if (entry.lastAttemptAt === 0) return true;
    // A backward clock jump must not turn the retry gate into a tight loop.
    if (now < entry.lastAttemptAt) return false;
    return now - entry.lastAttemptAt >= CATALOG_RETRY_MS;
  }

  /** @param {Source} source */
  function persistSource(source) {
    try {
      if (source.kind === "go") {
        const entry = source.entries.get("");
        if (entry && entry.data) source.store.Set(entry.data);
        return;
      }
      /** @type {Record<string, any>} */
      const models = {};
      Array.from(source.entries.entries())
        .filter(([, entry]) => entry.data && entry.fetchedAt > 0)
        .sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)
        .slice(0, OPENROUTER_CACHE_MODELS)
        .forEach(([key, entry]) => {
          models[key] = {
            fetchedAt: entry.fetchedAt,
            id: entry.data.id,
            name: entry.data.name,
            timed: entry.data.timed,
            flat: entry.data.flat,
          };
        });
      source.store.Set({ version: CACHE_VERSION, models });
    } catch {}
  }

  /**
   * Fetch one cache entry (Go global catalog, or OpenRouter endpoints for one
   * model). Concurrent callers share the in-flight request; failures keep the
   * last good data and expose the error.
   * @param {Source} source
   * @param {ResolvedModel} model
   * @returns {Promise<boolean>}
   */
  function refreshEntry(source, model) {
    const key = cacheKeyFor(source, model);
    const entry = cacheEntryFor(source, key);
    if (entry.inflight) return entry.inflight;
    entry.fetching = true;
    entry.lastAttemptAt = nowMs();
    // Keep the previous failure visible while retrying, so the pill stays
    // "Peak usage unknown" until fresh data actually arrives.
    invalidate();

    const url = source.kind === "go" ? GO_CATALOG_URL : openRouterEndpointsUrl(key);
    entry.inflight = (async () => {
      let ok = false;
      try {
        const res = await Http.FetchAsync({
          url,
          method: "GET",
          headers: { Accept: "application/json" },
          timeout: source.timeoutSec,
        });
        if (!res || !res.ok) {
          const reason = res && res.error ? res.error : `HTTP ${res ? res.status : "error"}`;
          throw new Error(reason);
        }
        let payload = res.json;
        if (payload === undefined && typeof res.text === "string" && res.text) {
          try {
            payload = JSON.parse(res.text);
          } catch {
            throw new Error("catalog response was not valid JSON");
          }
        }
        const fetchedAt = nowMs();
        if (source.kind === "go") {
          const parsed = parseGoCatalog(payload, fetchedAt);
          if (!parsed) throw new Error("catalog response contained no usable pricing");
          entry.data = parsed;
          entry.fetchedAt = parsed.fetchedAt;
          entry.compiled = null;
          entry.ruleCache.clear();
          entry.lastError = "";
          persistSource(source);
          ok = true;
        } else {
          const parsed = parseOpenRouterEndpointCatalog(payload, key);
          if (!parsed) throw new Error("endpoint response contained no usable pricing");
          entry.data = parsed;
          entry.fetchedAt = fetchedAt;
          entry.compiled = schedule.compileOpenRouterEndpoints(parsed);
          entry.ruleCache.clear();
          entry.lastError = "";
          persistSource(source);
          ok = true;
        }
      } catch (err) {
        entry.lastError = err instanceof Error ? err.message : String(err);
      } finally {
        entry.fetching = false;
        entry.inflight = null;
        invalidate();
      }
      return ok;
    })();

    return entry.inflight;
  }

  function maybeRefresh() {
    const model = resolveModel();
    if (!model) return;
    const source = sourceByProvider.get(model.providerId);
    if (!source) return;
    const key = cacheKeyFor(source, model);
    const entry = cacheEntryFor(source, key);
    if (shouldRefresh(source, key, entry, nowMs())) void refreshEntry(source, model);
  }

  /**
   * @param {string} sessionId
   * @returns {ComposerPillView | null}
   */
  function showComposerPill(sessionId) {
    const now = nowMs();
    const info = currentStatus(sessionId, now);
    if (info.kind === "unknown") {
      return {
        label: "Peak usage unknown",
        icon: ICON,
        tone: "warning",
        title: unknownTitleFor(info),
      };
    }
    if (info.kind === "openrouter") {
      const plan = info.plan;
      if (plan.kind === "all-peak-same") {
        return {
          label: `Peak usage ${formatFactor(plan.factor)}`,
          icon: ICON,
          tone: "warning",
          title: openRouterTitleFor(info, now),
        };
      }
      if (plan.kind === "all-peak-varies") {
        return {
          label: "Peak usage varies",
          icon: ICON,
          tone: "warning",
          title: openRouterTitleFor(info, now),
        };
      }
      if (plan.kind === "mixed") {
        return {
          label: "Peak usage possible",
          icon: ICON,
          tone: "warning",
          title: openRouterTitleFor(info, now),
        };
      }
      if (plan.kind === "soon") {
        return {
          label: "Peak Usage Soon",
          icon: ICON,
          tone: "success",
          title: openRouterTitleFor(info, now),
        };
      }
      if (plan.kind === "possible-soon") {
        return {
          label: "Peak usage possible soon",
          icon: ICON,
          tone: "warning",
          title: openRouterTitleFor(info, now),
        };
      }
      return null;
    }
    if (info.kind !== "scheduled") return null;
    const peak = info.state.peak;
    if (!peak && !isOffpeakPillVisible(info, now)) return null;
    return {
      label: peak ? `Peak usage ${formatFactor(info.state.factor)}` : "Peak Usage Soon",
      icon: ICON,
      tone: peak ? "warning" : "success",
      title: titleFor(info),
    };
  }

  /**
   * @param {any} view
   * @param {any} props
   */
  function renderComposerMenu(view, props) {
    const info = currentStatus(props.sessionId);
    if (info.kind === "unknown") return unknownPopover(view, info);
    if (info.kind === "scheduled") return scheduledPopover(view, info);
    if (info.kind === "openrouter") return openRouterPopover(view, info);
    return unavailablePopover(view, info);
  }

  /** @param {any} info */
  function showToast(info) {
    if (info.kind === "unknown") {
      Toast.Show({
        title: "Peak usage unknown",
        description: `${displayName(info)} peak pricing is unknown because the ${info.source.label} catalog could not be refreshed: ${info.cacheEntry.lastError}.`,
        icon: ICON,
        variant: "error",
      });
      return;
    }
    if (info.kind === "openrouter") {
      const now = nowMs();
      const plan = info.plan;
      let title = "Off-peak pricing";
      if (plan.kind === "all-peak-same") title = `Peak usage ${formatFactor(plan.factor)}`;
      else if (plan.kind === "all-peak-varies") title = "Peak usage varies";
      else if (plan.kind === "mixed") title = "Peak usage possible";
      else if (plan.kind === "soon") title = "Peak Usage Soon";
      else if (plan.kind === "possible-soon") title = "Peak usage possible soon";
      Toast.Show({
        title,
        description: `${displayName(info)} on OpenRouter: ${openRouterStateDetail(plan)}${openRouterWindowToast(plan, now)}`,
        icon: ICON,
        variant: "default",
        duration: 8,
      });
      return;
    }
    if (info.kind === "scheduled") {
      const now = nowMs();
      const name = displayName(info);
      const peak = info.state.peak;
      const title = peak ? `Peak usage ${formatFactor(info.state.factor)}` : "Off-peak pricing";
      const detail = peak
        ? `${name} is billed at peak rates (${formatFactor(info.state.factor)} the off-peak prices) on ${info.source.label}. ${nextChangeToastText(info, now)}`
        : `${name} is billed at off-peak rates on ${info.source.label}. ${nextChangeToastText(info, now)}`;
      Toast.Show({ title, description: detail, icon: ICON, variant: "default", duration: 8 });
      return;
    }
    if (info.kind === "no-catalog") {
      Toast.Show({
        title: `${info.source.label} pricing unavailable`,
        description: info.cacheEntry.lastError
          ? `Could not load the ${info.source.label} catalog: ${info.cacheEntry.lastError}`
          : `The ${info.source.label} catalog has not loaded yet.`,
        icon: ICON,
        variant: "error",
      });
      return;
    }
    if (info.kind === "no-model") {
      Toast.Show({
        title: "No model selected",
        description: "Select an OpenCode Go or OpenRouter model to check peak pricing.",
        icon: ICON,
        variant: "default",
      });
      return;
    }
    if (info.kind === "unsupported-provider") {
      Toast.Show({
        title: "OpenCode Go & OpenRouter only",
        description:
          "The selected model is not an OpenCode Go or OpenRouter model. Peak Usage appears only for time-priced models from those providers.",
        icon: ICON,
        variant: "default",
      });
      return;
    }
    if (info.kind === "unknown-model") {
      Toast.Show({
        title: "No Go pricing found",
        description: `${info.model.providerId}/${info.model.modelId} is not listed in the current OpenCode Go catalog.`,
        icon: ICON,
        variant: "default",
      });
      return;
    }
    if (info.kind === "flat") {
      Toast.Show({
        title: "Flat pricing",
        description:
          info.source.kind === "openrouter"
            ? `${displayName(info)} has no time-based peak/off-peak pricing across its listed OpenRouter endpoints.`
            : `${displayName(info)} has no peak/off-peak rates in the OpenCode Go catalog.`,
        icon: ICON,
        variant: "default",
      });
      return;
    }
    Toast.Show({
      title: "Peak schedule unavailable",
      description: `${displayName(info)} has ${info.source.label} pricing rules this plugin cannot evaluate: ${info.rule.reason}`,
      icon: ICON,
      variant: "default",
    });
  }

  ctx.AddComposerPill({
    id: "status",
    order: 110,
    show: (props) => showComposerPill(props.sessionId),
    renderMenu: (view, props) => renderComposerMenu(view, props),
  });

  ctx.AddCommand({
    id: "status",
    title: "Peak Usage: Refresh pricing & show status",
    description:
      "Refresh the active provider's Go catalog or selected OpenRouter model's endpoint catalog and report the peak or off-peak status.",
    keywords: "peak pricing go openrouter deepseek minimax off-peak billing endpoints",
    slash: { name: "peak-usage" },
    run: async () => {
      const before = currentStatus(undefined);
      if (before.kind !== "no-model" && before.kind !== "unsupported-provider") {
        await refreshEntry(before.source, before.model);
      }
      showToast(currentStatus(undefined));
    },
  });

  /**
   * @param {string} label
   * @param {() => void} connect
   */
  const safeConnect = (label, connect) => {
    try {
      connect();
    } catch (err) {
      console.warn(`[peak-usage] ${label} unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const syncAndMaybeRefresh = () => {
    syncView();
    maybeRefresh();
  };

  safeConnect("Composer.PickerChanged", () => Composer.PickerChanged.Connect(syncAndMaybeRefresh));
  safeConnect("Composer.FocusChanged", () =>
    Composer.FocusChanged.Connect((focused) => {
      if (focused) syncAndMaybeRefresh();
    }),
  );
  safeConnect("Models.Changed", () => Models.Changed.Connect(syncView));
  safeConnect("Sessions.RoutedChanged", () => Sessions.RoutedChanged.Connect(syncView));
  safeConnect("Sessions.Changed", () => Sessions.Changed.Connect(syncView));
  safeConnect("session.updated", () => Server.OnEvent("session.updated").Connect(syncView));
  safeConnect("session.model.selected", () => Server.OnEvent("session.model.selected").Connect(syncView));
  safeConnect("ctx.FocusChanged", () =>
    ctx.FocusChanged.Connect((focused) => {
      if (focused) syncAndMaybeRefresh();
    }),
  );
  safeConnect("App.VisibilityChanged", () =>
    App.VisibilityChanged.Connect((visible) => {
      if (visible) syncAndMaybeRefresh();
    }),
  );

  ctx.Disposing.Connect(() => {
    disposed = true;
  });

  syncView();
  maybeRefresh();

  // Re-evaluate the clock once per minute, just after :00. Model/session,
  // focus and visibility events still update the pill immediately; there is
  // no per-second polling loop.
  task.spawn(async () => {
    while (!disposed) {
      const target = Math.floor(nowMs() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
      while (!disposed && nowMs() < target) {
        const remainingMs = target - nowMs();
        await task.wait(Math.max(0.01, remainingMs / 1000 + MINUTE_GUARD_MS / 1000));
      }
      if (disposed) return;
      syncView();
      maybeRefresh();
    }
  });

  console.log("[peak-usage] window half loaded");
});
