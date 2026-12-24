// Host-agnostic Peak Usage engine shared by the Desktop GUI and TUI parts.
// Owns persistent catalog caches, lazy refresh/TTL/retry gating, and status
// evaluation. No host UI APIs and no hardcoded peak pricing data.
import * as schedule from "./schedule.js";
import type { CacheEntry, EngineOptions, ModelStatus, ResolvedModel, Source, SourceDef } from "./types.js";
import {
  CACHE_VERSION,
  GO_CATALOG_URL,
  GO_PROVIDER_ID,
  OPENROUTER_PROVIDER_ID,
  findGoModel,
  normalizeCachedCatalog,
  normalizeOpenRouterEndpointCache,
  openRouterEndpointsUrl,
  parseGoCatalog,
  parseOpenRouterEndpointCatalog,
} from "./catalog.js";

const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_RETRY_MS = 60_000;
const MINUTE_MS = 60_000;
/** Show the green off-peak pill only when the next peak starts this soon. */
const OFFPEAK_LEAD_MS = 60 * 60_000;
/** Wake a hair after :00 so the new minute has definitely started. */
const MINUTE_GUARD_MS = 20;
const OPENROUTER_CACHE_MODELS = 12;




const SOURCE_DEFS: SourceDef[] = [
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


function newCacheEntry(): CacheEntry {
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


function createEngine(options: EngineOptions) {
  const nowMs = options.now;
  const notify = () => {
    if (!options.onChange) return;
    try {
      options.onChange();
    } catch {}
  };

  
  function readStore(name: string) {
    try {
      return options.readStore(name);
    } catch {
      return null;
    }
  }

  
  const sources: Source[] = SOURCE_DEFS.map((def) => {
    const source = { ...def, entries: new Map() };
    const saved = readStore(def.storeName);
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
    return  (source as Source);
  });
  
  const sourceByProvider: Map<string, Source> = new Map(sources.map((source) => [source.providerId, source]));

  
  function sourceForProvider(providerId: string) {
    return sourceByProvider.get(providerId) || null;
  }

  
  function cacheKeyFor(source: Source, model: ResolvedModel) {
    if (source.kind === "go") return "";
    // OpenCode may prefix the provider id ("openrouter/openai/gpt-6"); the
    // OpenRouter model id itself is "author/slug". Strip the provider prefix
    // only when a slug remains, so models authored by "openrouter" itself
    // (e.g. "openrouter/auto") keep their full author/slug id.
    const prefix = `${OPENROUTER_PROVIDER_ID}/`;
    const rest = model.modelId.startsWith(prefix) ? model.modelId.slice(prefix.length) : model.modelId;
    return rest.includes("/") ? rest : model.modelId;
  }

  
  function cacheEntryFor(source: Source, key: string): CacheEntry {
    let entry = source.entries.get(key);
    if (!entry) {
      entry = newCacheEntry();
      source.entries.set(key, entry);
    }
    return entry;
  }

  
  function goRuleFor(entry: CacheEntry, modelEntry: any) {
    let rule = entry.ruleCache.get(modelEntry.id);
    if (!rule) {
      rule = schedule.buildRule(modelEntry.multipliers);
      entry.ruleCache.set(modelEntry.id, rule);
    }
    return rule;
  }

  
  function catalogStatusForModel(source: Source, model: ResolvedModel, cacheEntry: CacheEntry, now: number): ModelStatus {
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

  
  function statusForModel(model: ResolvedModel, now: number): ModelStatus {
    const source = sourceByProvider.get(model.providerId);
    if (!source) return { kind: "unsupported-provider", model };
    const cacheEntry = cacheEntryFor(source, cacheKeyFor(source, model));
    const cached = catalogStatusForModel(source, model, cacheEntry, now);
    // A failed refresh must never be presented as a current verdict. Keep the
    // cached result alongside it for the detail popover/dialog.
    if (cacheEntry.lastError) return { kind: "unknown", model, source, cacheEntry, cached };
    return cached;
  }

  
  function shouldRefresh(source: Source, key: string, entry: CacheEntry, now: number) {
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

  
  function persistSource(source: Source) {
    try {
      if (source.kind === "go") {
        const entry = source.entries.get("");
        if (entry && entry.data) options.writeStore(source.storeName, entry.data);
        return;
      }
      
      const models: Record<string, any> = {};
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
      options.writeStore(source.storeName, { version: CACHE_VERSION, models });
    } catch {}
  }

  /** Fetch one cache entry (Go global catalog, or OpenRouter endpoints for one model). Concurrent callers share the in-flight request; failures keep the last good data and expose the error. */
  function refreshEntry(source: Source, model: ResolvedModel): Promise<boolean> {
    const key = cacheKeyFor(source, model);
    const entry = cacheEntryFor(source, key);
    if (entry.inflight) return entry.inflight;
    entry.fetching = true;
    entry.lastAttemptAt = nowMs();
    // Keep the previous failure visible while retrying, so the pill stays
    // "Peak usage unknown" until fresh data actually arrives.
    notify();

    const url = source.kind === "go" ? GO_CATALOG_URL : openRouterEndpointsUrl(key);
    entry.inflight = (async () => {
      let ok = false;
      try {
        const res = await options.fetchAsync({
          url,
          method: "GET",
          headers: { Accept: "application/json" },
          timeoutSec: source.timeoutSec,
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
        notify();
      }
      return ok;
    })();

    return entry.inflight;
  }

  
  function maybeRefresh(model: ResolvedModel) {
    if (!model) return;
    const source = sourceByProvider.get(model.providerId);
    if (!source) return;
    const key = cacheKeyFor(source, model);
    const entry = cacheEntryFor(source, key);
    if (shouldRefresh(source, key, entry, nowMs())) void refreshEntry(source, model);
  }

  
  function refreshForModel(model: ResolvedModel) {
    const source = sourceByProvider.get(model.providerId);
    if (!source) return Promise.resolve(false);
    return refreshEntry(source, model);
  }

  return {
    now: nowMs,
    sourceForProvider,
    cacheKeyFor,
    cacheEntryFor,
    statusForModel,
    maybeRefresh,
    refreshForModel,
    refreshEntry,
    shouldRefresh,
  };
}

export {
  CATALOG_TTL_MS,
  CATALOG_RETRY_MS,
  MINUTE_GUARD_MS,
  MINUTE_MS,
  OFFPEAK_LEAD_MS,
  OPENROUTER_CACHE_MODELS,
  SOURCE_DEFS,
  createEngine,
};
