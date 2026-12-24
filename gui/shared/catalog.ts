// OpenCode Go catalog and formatting helpers. Pure, JSON-safe, no host APIs.
import type {
  CachedOpenRouterEndpointModel,
  Catalog,
  CatalogModel,
  OpenRouterEndpointCache,
  OpenRouterEndpointModel,
  OpenRouterFlatEndpoint,
  OpenRouterTimedEndpoint,
  PriceVector,
} from "./types.js";const GO_PROVIDER_ID = "opencode-go";
const GO_CATALOG_URL = "https://opencode.ai/inference/go/v1/models";
const OPENROUTER_PROVIDER_ID = "openrouter";
const OPENROUTER_ENDPOINTS_BASE = "https://openrouter.ai/api/v1/models";
const CACHE_VERSION = 1;




function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}


function isPlainRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}


function modelEntries(payload: unknown) {
  if (Array.isArray(payload)) return payload;
  if (isPlainRecord(payload) && Array.isArray(payload.data)) return payload.data;
  return [];
}

/** Parse the public OpenCode Go model list into a compact, JSON-safe cache. Returns null when the payload has no usable models, so a bad response never replaces a working cache. */
function parseGoCatalog(payload: unknown, now?: number): Catalog | null {
  const entries = modelEntries(payload);
  
  const models: Record<string, CatalogModel> = {};
  let count = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const item =  (entry as Record<string, any>);
    if (typeof item.id !== "string" || !item.id.trim()) continue;
    const text = isPlainRecord(item.cost) && isPlainRecord(item.cost.text) ? item.cost.text : null;
    const input = text && isPlainRecord(text.input) ? text.input : null;
    const output = text && isPlainRecord(text.output) ? text.output : null;
    const inputPrice = input ? input.price : undefined;
    const outputPrice = output ? output.price : undefined;
    if (!isFiniteNumber(inputPrice) || !isFiniteNumber(outputPrice) || inputPrice < 0 || outputPrice < 0) continue;

    const cache = input && isPlainRecord(input.cache) ? input.cache : {};
    const readPrice = cache.read;
    const writePrice = cache.write;
    models[item.id] = {
      id: item.id,
      name: typeof item.name === "string" && item.name.trim() ? item.name : item.id,
      canonicalId: typeof item.canonical_id === "string" ? item.canonical_id : "",
      price: {
        input: inputPrice,
        output: outputPrice,
        cacheRead: isFiniteNumber(readPrice) && readPrice >= 0 ? readPrice : 0,
        cacheWrite: isFiniteNumber(writePrice) && writePrice >= 0 ? writePrice : 0,
      },
      multipliers: item.cost && Array.isArray(item.cost.multipliers) ? item.cost.multipliers : [],
    };
    count++;
  }

  if (count === 0) return null;
  return {
    version: CACHE_VERSION,
    fetchedAt: isFiniteNumber(now) ? now : Date.now(),
    models,
  };
}

/** Validate a catalog loaded from persistent storage. Returns the catalog or null when the stored value is missing or malformed. */
function normalizeCachedCatalog(saved: unknown): Catalog | null {
  if (!isPlainRecord(saved)) return null;
  const value = saved;
  if (value.version !== CACHE_VERSION || !isFiniteNumber(value.fetchedAt)) return null;
  if (!isPlainRecord(value.models)) return null;

  
  const models: Record<string, CatalogModel> = {};
  for (const [key, raw] of Object.entries(value.models)) {
    if (!isPlainRecord(raw)) return null;
    const entry = raw;
    if (typeof entry.id !== "string" || !entry.id) return null;
    if (entry.id !== key) return null;
    if (!isPlainRecord(entry.price)) return null;
    const price = entry.price;
    if (
      !isFiniteNumber(price.input) ||
      !isFiniteNumber(price.output) ||
      !isFiniteNumber(price.cacheRead) ||
      !isFiniteNumber(price.cacheWrite) ||
      price.input < 0 ||
      price.output < 0 ||
      price.cacheRead < 0 ||
      price.cacheWrite < 0
    ) {
      return null;
    }
    if (!Array.isArray(entry.multipliers)) return null;
    models[key] = {
      id: entry.id,
      name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
      canonicalId: typeof entry.canonicalId === "string" ? entry.canonicalId : "",
      price: {
        input: price.input,
        output: price.output,
        cacheRead: price.cacheRead,
        cacheWrite: price.cacheWrite,
      },
      multipliers: entry.multipliers,
    };
  }
  if (Object.keys(models).length === 0) return null;
  return { version: CACHE_VERSION, fetchedAt: value.fetchedAt, models };
}

/** Find a Go catalog entry for the model id the composer reports. */
function findGoModel(catalog: ReturnType<typeof normalizeCachedCatalog>, modelId: string) {
  if (!catalog || !catalog.models || typeof modelId !== "string") return null;
  let id = modelId.trim();
  if (!id) return null;
  if (id.startsWith(`${GO_PROVIDER_ID}/`)) id = id.slice(GO_PROVIDER_ID.length + 1);
  if (catalog.models[id]) return catalog.models[id];
  for (const entry of Object.values(catalog.models)) {
    const candidate =  (entry as { id: string, canonicalId: string });
    if (candidate.canonicalId && (candidate.canonicalId === modelId || candidate.canonicalId === id)) {
      return entry;
    }
  }
  return null;
}

// ---- OpenRouter per-model endpoint catalog ---------------------------------



/** Endpoint list URL for one OpenRouter model id ("author/slug"). */
function openRouterEndpointsUrl(modelId: string) {
  const path = String(modelId).split("/").map(encodeURIComponent).join("/");
  return `${OPENROUTER_ENDPOINTS_BASE}/${path}/endpoints`;
}


function hasTimeCondition(raw: unknown) {
  return (
    isPlainRecord(raw) &&
    (Object.prototype.hasOwnProperty.call(raw, "utc_start") ||
      Object.prototype.hasOwnProperty.call(raw, "utc_end") ||
      Object.prototype.hasOwnProperty.call(raw, "utc_days"))
  );
}


function parseOpenRouterUsd(value: unknown) {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(number) || number < 0) return null;
  // USD per 1M tokens, rounded to avoid 1.9800000000000002-style artifacts.
  return Math.round(number * 1_000_000 * 1_000_000) / 1_000_000;
}


function openRouterBasePrice(pricing: Record<string, any>) {
  const input = parseOpenRouterUsd(pricing.prompt);
  const output = parseOpenRouterUsd(pricing.completion);
  if (input === null || output === null || input <= 0 || output <= 0) return null;
  const cacheRead = parseOpenRouterUsd(pricing.input_cache_read);
  const cacheWrite = parseOpenRouterUsd(pricing.input_cache_write);
  return {
    input,
    output,
    cacheRead: cacheRead === null ? 0 : cacheRead,
    cacheWrite: cacheWrite === null ? 0 : cacheWrite,
  };
}


function readPriceVector(raw: unknown): PriceVector | null {
  if (!isPlainRecord(raw)) return null;
  const parts = [raw.input, raw.output, raw.cacheRead, raw.cacheWrite];
  if (parts.some((part) => !isFiniteNumber(part) || part < 0)) return null;
  return {
    input:  (raw.input as number),
    output:  (raw.output as number),
    cacheRead:  (raw.cacheRead as number),
    cacheWrite:  (raw.cacheWrite as number),
  };
}

/** Parse `/api/v1/models/{author}/{slug}/endpoints` into the compact endpoint set for one model. Endpoints without a time-window override are recorded as flat; time-window endpoints keep their base price and raw timed overrides. */
function parseOpenRouterEndpointCatalog(payload: unknown, fallbackId?: string): OpenRouterEndpointModel | null {
  if (!isPlainRecord(payload) || !isPlainRecord(payload.data)) return null;
  const data = payload.data;
  if (!Array.isArray(data.endpoints)) return null;
  const id =
    typeof fallbackId === "string" && fallbackId.trim()
      ? fallbackId.trim()
      : typeof data.id === "string" && data.id.trim()
        ? data.id
        : "";
  if (!id) return null;

  
  const timed: OpenRouterTimedEndpoint[] = [];
  
  const flat: OpenRouterFlatEndpoint[] = [];

  data.endpoints.forEach((raw, index) => {
    if (!isPlainRecord(raw)) return;
    const tag = typeof raw.tag === "string" && raw.tag.trim() ? raw.tag.trim() : "";
    const providerName =
      typeof raw.provider_name === "string" && raw.provider_name.trim()
        ? raw.provider_name.trim()
        : tag || `Endpoint ${index + 1}`;
    const endpointId = tag || providerName;
    const pricing = isPlainRecord(raw.pricing) ? raw.pricing : null;
    const overrides = pricing && Array.isArray(pricing.overrides) ? pricing.overrides : [];
    const timedOverrides = overrides.filter(hasTimeCondition);
    if (timedOverrides.length === 0) {
      flat.push({ providerName, tag: endpointId });
      return;
    }
    timed.push({
      providerName,
      tag: endpointId,
      price: pricing ? openRouterBasePrice(pricing) : null,
      overrides: timedOverrides.map((override) => JSON.parse(JSON.stringify(override))),
    });
  });

  return {
    id,
    name: typeof data.name === "string" && data.name.trim() ? data.name : id,
    timed,
    flat,
  };
}

/** Validate a cached endpoint map loaded from persistent storage. */
function normalizeOpenRouterEndpointCache(saved: unknown): OpenRouterEndpointCache | null {
  if (!isPlainRecord(saved)) return null;
  if (saved.version !== CACHE_VERSION || !isPlainRecord(saved.models)) return null;
  
  const models: Record<string, CachedOpenRouterEndpointModel> = {};
  for (const [key, raw] of Object.entries(saved.models)) {
    if (!isPlainRecord(raw)) return null;
    if (raw.id !== key || typeof raw.id !== "string" || !raw.id) return null;
    if (!isFiniteNumber(raw.fetchedAt) || !Array.isArray(raw.timed) || !Array.isArray(raw.flat)) return null;
    const timed = [];
    for (const item of raw.timed) {
      if (!isPlainRecord(item)) return null;
      if (typeof item.providerName !== "string" || !item.providerName || typeof item.tag !== "string") return null;
      if (item.price !== null && !readPriceVector(item.price)) return null;
      if (!Array.isArray(item.overrides)) return null;
      for (const override of item.overrides) {
        if (!hasTimeCondition(override)) return null;
      }
      timed.push({
        providerName: item.providerName,
        tag: item.tag,
        price: item.price === null ? null : readPriceVector(item.price),
        overrides: item.overrides,
      });
    }
    const flat = [];
    for (const item of raw.flat) {
      if (!isPlainRecord(item) || typeof item.providerName !== "string" || !item.providerName || typeof item.tag !== "string") {
        return null;
      }
      flat.push({ providerName: item.providerName, tag: item.tag });
    }
    models[key] = {
      fetchedAt: raw.fetchedAt,
      id: raw.id,
      name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
      timed,
      flat,
    };
  }
  return { version: CACHE_VERSION, models };
}

/** Format a USD token rate without losing small cache-read prices. */
function formatUsd(value: number) {
  if (!isFiniteNumber(value)) return "$—";
  let decimals = 2;
  while (decimals < 6) {
    const scaled = value * 10 ** decimals;
    if (Math.abs(scaled - Math.round(scaled)) <= 1e-9 * Math.max(1, Math.abs(scaled))) break;
    decimals++;
  }
  return `$${value.toFixed(decimals)}`;
}


function formatFactor(factor: number) {
  if (!isFiniteNumber(factor)) return "";
  const rounded = Number(factor.toFixed(2));
  return `×${rounded}`;
}

/** Compact remaining-time label, e.g. "1h 23m" or "45s". */
function formatRemaining(ms: number) {
  if (!isFiniteNumber(ms) || ms <= 0) return "now";
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? `${days}d ${restHours}h` : `${days}d`;
}

export {
  CACHE_VERSION,
  GO_CATALOG_URL,
  GO_PROVIDER_ID,
  OPENROUTER_ENDPOINTS_BASE,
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
};
