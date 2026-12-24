// Pure OpenCode Go peak-pricing schedule logic. No host APIs.
//
// The live Go catalog describes time-based prices with `cost.multipliers[]`:
// `when` conditions built from utc_days / utc_hours / utc_minutes with
// any / all / not combinators, and a numeric `factor`.
//
// A rule is compiled into a 7-day UTC minute profile. Anything the evaluator
// cannot prove (an unsupported condition or factor shape) marks the rule
// unsupported instead of silently treating it as off-peak.

"use strict";

const MINUTE_MS = 60_000;
const DAY_MINUTES = 1440;
const WEEK_MINUTES = 7 * DAY_MINUTES;

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * @typedef {{ gte?: unknown, gt?: unknown, lte?: unknown, lt?: unknown, eq?: unknown, ne?: unknown, in?: unknown, nin?: unknown, not_in?: unknown }} Descriptor
 * @typedef {{ when: Record<string, unknown>, factor: number }} Multiplier
 * @typedef {{ start: number, end: number, factor: number }} PeakSegment
 * @typedef {{ status: "ok", profile: Float64Array, multipliers: Multiplier[], windows: PeakSegment[][], maxFactor: number, reason: "" }} Rule
 * @typedef {{ status: "unsupported", profile: null, multipliers: Multiplier[], windows: PeakSegment[][], maxFactor: 1, reason: string }} UnsupportedRule
 * @typedef {Rule | UnsupportedRule} BuiltRule
 * @typedef {{ at: number, fromFactor: number, factor: number, kind: "peak-start" | "peak-end" | "change" }} NextChange
 * @typedef {{ status: "peak" | "offpeak" | "unsupported", peak: boolean, factor: number, next: NextChange | null }} Evaluation
 * @typedef {{ input: number, output: number, cacheRead: number, cacheWrite: number }} PriceVector
 * @typedef {{ days: number[] | null, start: number | null, end: number | null, price: { input?: number, output?: number, cacheRead?: number, cacheWrite?: number } }} OpenRouterWindow
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse "HH:MM" (or "HH:MM:00") into minutes after UTC midnight.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseClock(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})(?::(00))?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 24 || minutes > 59 || (hours === 24 && minutes !== 0)) return null;
  return hours * 60 + minutes;
}

/**
 * Parse a weekday name ("mon") or number (0 = Sunday) into 0..6.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseDay(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const day = Math.floor(value);
    return day >= 0 && day <= 6 ? day : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const day = Number(text);
    return day >= 0 && day <= 6 ? day : null;
  }
  const key = text.slice(0, 3);
  const index = DAY_KEYS.indexOf(key);
  if (index < 0) return null;
  const full = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][index];
  return text === key || text === full ? index : null;
}

/**
 * Parse a numeric descriptor value.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseNumber(value) {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
}

/**
 * @param {unknown} value
 * @param {(value: unknown) => number | null} parse
 * @returns {unknown[] | null}
 */
function parseList(value, parse) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const item of value) {
    const parsed = parse(item);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
}

const COMPARISON_KEYS = new Set(["in", "nin", "not_in", "eq", "ne", "gte", "ge", "gt", "lte", "le", "lt"]);
const LIST_KEYS = new Set(["in", "nin", "not_in"]);

/**
 * Check that a descriptor only uses operators we understand and has valid values.
 * @param {unknown} descriptor
 * @param {(value: unknown) => number | null} parse
 */
function descriptorSupported(descriptor, parse) {
  if (!isPlainObject(descriptor)) {
    return parse(descriptor) !== null;
  }
  const keys = Object.keys(descriptor);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (!COMPARISON_KEYS.has(key)) return false;
    const value = descriptor[key];
    if (LIST_KEYS.has(key)) {
      if (parseList(value, parse) === null) return false;
    } else if (parse(value) === null) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluate a comparison descriptor against an actual value.
 * @param {number} actual
 * @param {unknown} descriptor
 * @param {(value: unknown) => number | null} parse
 */
function compareDescriptor(actual, descriptor, parse) {
  if (!isPlainObject(descriptor)) {
    const expected = parse(descriptor);
    return expected !== null && actual === expected;
  }
  for (const [key, raw] of Object.entries(descriptor)) {
    if (LIST_KEYS.has(key)) {
      const values = parseList(raw, parse);
      if (values === null) return null;
      const includes = values.includes(actual);
      if (key === "in" && !includes) return false;
      if ((key === "nin" || key === "not_in") && includes) return false;
      continue;
    }
    const expected = parse(raw);
    if (expected === null) return null;
    if (key === "eq" && actual !== expected) return false;
    if (key === "ne" && actual === expected) return false;
    if ((key === "gte" || key === "ge") && !(actual >= expected)) return false;
    if (key === "gt" && !(actual > expected)) return false;
    if ((key === "lte" || key === "le") && !(actual <= expected)) return false;
    if (key === "lt" && !(actual < expected)) return false;
  }
  return true;
}

/**
 * Whether every branch of a `when` condition is something we can evaluate.
 * @param {unknown} when
 */
function conditionSupported(when) {
  if (when === true) return true;
  if (!isPlainObject(when)) return false;
  const keys = Object.keys(when);
  if (keys.length === 0) return true;
  for (const key of keys) {
    const value = when[key];
    if (key === "any" || key === "all") {
      if (!Array.isArray(value) || value.length === 0) return false;
      if (!value.every((item) => conditionSupported(item))) return false;
    } else if (key === "not") {
      if (!conditionSupported(value)) return false;
    } else if (key === "utc_days") {
      if (!descriptorSupported(value, parseDay)) return false;
    } else if (key === "utc_hours") {
      if (!descriptorSupported(value, parseClock)) return false;
    } else if (key === "utc_minutes") {
      if (!descriptorSupported(value, parseNumber)) return false;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Evaluate a `when` condition for a UTC day and minute of day.
 * Returns null for conditions outside the supported vocabulary.
 * @param {unknown} when
 * @param {number} day 0 = Sunday
 * @param {number} minutes minutes after UTC midnight
 * @returns {boolean | null}
 */
function evaluateCondition(when, day, minutes) {
  if (when === true) return true;
  if (!isPlainObject(when)) return null;
  for (const [key, value] of Object.entries(when)) {
    let result;
    if (key === "any" || key === "all") {
      if (!Array.isArray(value) || value.length === 0) return null;
      const results = value.map((item) => evaluateCondition(item, day, minutes));
      if (key === "any") {
        if (results.some((item) => item === true)) result = true;
        else if (results.some((item) => item === null)) return null;
        else result = false;
      } else {
        if (results.some((item) => item === false)) result = false;
        else if (results.some((item) => item === null)) return null;
        else result = true;
      }
    } else if (key === "not") {
      const inner = evaluateCondition(value, day, minutes);
      result = inner === null ? null : !inner;
    } else if (key === "utc_days") {
      result = compareDescriptor(day, value, parseDay);
    } else if (key === "utc_hours") {
      result = compareDescriptor(minutes, value, parseClock);
    } else if (key === "utc_minutes") {
      result = compareDescriptor(minutes, value, parseNumber);
    } else {
      return null;
    }
    if (result === false) return false;
    if (result === null) return null;
  }
  return true;
}

/**
 * @param {string} reason
 * @returns {UnsupportedRule}
 */
function unsupported(reason) {
  return {
    status: "unsupported",
    profile: null,
    multipliers: [],
    windows: [],
    maxFactor: 1,
    reason,
  };
}

/**
 * Compile catalog multipliers into a weekly UTC profile.
 * @param {unknown} rawMultipliers
 * @returns {BuiltRule}
 */
function buildRule(rawMultipliers) {
  if (rawMultipliers === undefined || rawMultipliers === null) rawMultipliers = [];
  if (!Array.isArray(rawMultipliers)) return unsupported("Cost multipliers are not a list.");

  /** @type {Multiplier[]} */
  const multipliers = [];
  for (const raw of rawMultipliers) {
    if (!isPlainObject(raw)) return unsupported("A cost multiplier is not an object.");
    if (typeof raw.factor !== "number" || !Number.isFinite(raw.factor) || raw.factor < 0) {
      return unsupported("A cost multiplier has a non-numeric factor.");
    }
    if (raw.factor === 1) continue;
    const when = raw.when === undefined ? {} : raw.when;
    if (!conditionSupported(when)) {
      return unsupported("A cost multiplier uses timing conditions this plugin cannot evaluate.");
    }
    multipliers.push({ when: /** @type {Record<string, unknown>} */ (when), factor: raw.factor });
  }

  const profile = new Float64Array(WEEK_MINUTES);
  let maxFactor = 1;
  for (let day = 0; day < 7; day++) {
    for (let minute = 0; minute < DAY_MINUTES; minute++) {
      let factor = 1;
      for (const multiplier of multipliers) {
        const matches = evaluateCondition(multiplier.when, day, minute);
        if (matches === null) return unsupported("A cost multiplier uses timing conditions this plugin cannot evaluate.");
        if (matches) factor *= multiplier.factor;
      }
      profile[day * DAY_MINUTES + minute] = factor;
      if (factor > maxFactor) maxFactor = factor;
    }
  }

  return {
    status: "ok",
    profile,
    multipliers,
    windows: peakWindowsFromProfile(profile),
    maxFactor,
    reason: "",
  };
}

/**
 * Split the weekly profile into per-day peak segments (factor > 1).
 * @param {Float64Array} profile
 */
function peakWindowsFromProfile(profile) {
  /** @type {PeakSegment[][]} */
  const days = Array.from({ length: 7 }, () => []);
  for (let day = 0; day < 7; day++) {
    let start = null;
    let factor = 1;
    for (let minute = 0; minute <= DAY_MINUTES; minute++) {
      const value = minute < DAY_MINUTES ? profile[day * DAY_MINUTES + minute] : 1;
      const peak = value > 1;
      if (start !== null && (!peak || value !== factor)) {
        days[day].push({ start, end: minute, factor });
        start = null;
      }
      if (peak && start === null) {
        start = minute;
        factor = value;
      }
    }
  }
  return days;
}

/** @param {BuiltRule} rule */
function hasPeakWindows(rule) {
  return rule.status === "ok" && rule.windows.some((day) => day.length > 0);
}

/** @param {number} minute */
function clockLabel(minute) {
  const hours = Math.floor(minute / 60);
  const minutes = minute % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/** @param {string[]} items */
function listText(items) {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** @param {number[]} days */
function dayRangeLabel(days) {
  if (days.length === 7) return "Daily";
  if (days.length === 1) return DAY_SHORT[days[0]];
  return `${DAY_SHORT[days[0]]}–${DAY_SHORT[days[days.length - 1]]}`;
}

/**
 * Human-readable peak windows, e.g. "Mon–Fri HH:MM–HH:MM UTC".
 * Days are grouped in Monday-first order, matching how weekly schedules are read.
 * @param {BuiltRule} rule
 */
function formatWindows(rule) {
  if (rule.status !== "ok" || !hasPeakWindows(rule)) return "No peak windows";
  const order = [1, 2, 3, 4, 5, 6, 0];
  /** @type {{ days: number[], text: string }[]} */
  const groups = [];
  for (const day of order) {
    const segments = rule.windows[day];
    if (segments.length === 0) continue;
    const text = listText(segments.map((segment) => `${clockLabel(segment.start)}–${clockLabel(segment.end)}`));
    const previous = groups[groups.length - 1];
    const previousDay = previous && previous.days[previous.days.length - 1];
    const adjacent = previousDay !== undefined && order.indexOf(previousDay) + 1 === order.indexOf(day);
    if (previous && previous.text === text && adjacent) previous.days.push(day);
    else groups.push({ days: [day], text });
  }
  return `${groups.map((group) => `${dayRangeLabel(group.days)} ${group.text}`).join("; ")} UTC`;
}

/** @param {number} ms */
function weekMinute(ms) {
  const date = new Date(ms);
  return date.getUTCDay() * DAY_MINUTES + date.getUTCHours() * 60 + date.getUTCMinutes();
}

/**
 * Effective token-price multiplier at an instant (1 = off-peak / base price).
 * @param {BuiltRule} rule
 * @param {number} ms
 */
function factorAt(rule, ms) {
  if (rule.status !== "ok") return 1;
  const index = weekMinute(ms) % WEEK_MINUTES;
  return rule.profile[index];
}

/**
 * Next instant when the effective multiplier changes, or null for a constant schedule.
 * @param {BuiltRule} rule
 * @param {number} ms
 * @returns {NextChange | null}
 */
function nextTransition(rule, ms) {
  if (rule.status !== "ok") return null;
  const base = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
  const index = weekMinute(base) % WEEK_MINUTES;
  const current = rule.profile[index];
  for (let offset = 1; offset < WEEK_MINUTES; offset++) {
    const nextIndex = (index + offset) % WEEK_MINUTES;
    const factor = rule.profile[nextIndex];
    if (factor === current) continue;
    return {
      at: base + offset * MINUTE_MS,
      fromFactor: current,
      factor,
      kind: factor > 1 && current <= 1 ? "peak-start" : current > 1 && factor <= 1 ? "peak-end" : "change",
    };
  }
  return null;
}

/**
 * Next contiguous window in the opposite billing state after `ms`.
 * A peak window stays contiguous across multiplier changes while it remains
 * above 1; off-peak is every contiguous span at or below 1.
 * @param {BuiltRule} rule
 * @param {number} ms
 * @returns {{ start: number, end: number, peak: boolean } | null}
 */
function nextOppositeWindow(rule, ms) {
  if (rule.status !== "ok") return null;
  const base = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
  const index = weekMinute(base) % WEEK_MINUTES;
  const currentPeak = rule.profile[index] > 1;
  const wantPeak = !currentPeak;
  /** @param {number} offset */
  const matches = (offset) => (rule.profile[(index + offset) % WEEK_MINUTES] > 1) === wantPeak;

  let startOffset = 1;
  while (startOffset <= WEEK_MINUTES && !matches(startOffset)) startOffset++;
  if (startOffset > WEEK_MINUTES) return null;

  let endOffset = startOffset + 1;
  while (endOffset < startOffset + WEEK_MINUTES && matches(endOffset)) endOffset++;
  if (endOffset >= startOffset + WEEK_MINUTES) return null;

  return {
    start: base + startOffset * MINUTE_MS,
    end: base + endOffset * MINUTE_MS,
    peak: wantPeak,
  };
}

/**
 * Evaluate the rule at an instant.
 * @param {BuiltRule} rule
 * @param {number} ms
 * @returns {Evaluation}
 */
function evaluate(rule, ms) {
  if (rule.status !== "ok") {
    return { status: "unsupported", peak: false, factor: 1, next: null };
  }
  const factor = factorAt(rule, ms);
  const peak = factor > 1;
  return {
    status: peak ? "peak" : "offpeak",
    peak,
    factor,
    next: nextTransition(rule, ms),
  };
}

// ---- OpenRouter pricing.overrides -----------------------------------------

const EPSILON = 1e-9;
const OPENROUTER_TIME_KEYS = new Set(["utc_start", "utc_end", "utc_days"]);
const OPENROUTER_PRICE_KEYS = new Set([
  "prompt",
  "completion",
  "input_cache_read",
  "input_cache_write",
  "input_cache_write_1h",
  "image",
  "request",
  "web_search",
  "internal_reasoning",
  "audio",
  "audio_output",
  "input_audio_cache",
]);

/** @param {unknown} override */
function hasOpenRouterTimeCondition(override) {
  if (!isPlainObject(override)) return false;
  return "utc_start" in override || "utc_end" in override || "utc_days" in override;
}

/**
 * Parse OpenRouter's HHMM UTC clock (for example 1630 -> 16:30) into minutes.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseOpenRouterClock(value) {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value);
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return null;
  if (value < 0 || value > 2359) return null;
  const hours = Math.floor(value / 100);
  const minutes = value % 100;
  if (minutes > 59) return null;
  return hours * 60 + minutes;
}

/** @param {unknown} value */
function parseOpenRouterDays(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const seen = new Set();
  /** @type {number[]} */
  const days = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const day = parseDay(item);
    if (day === null || seen.has(day)) return null;
    seen.add(day);
    days.push(day);
  }
  return days;
}

/** @param {unknown} value */
function parsePricePerMillion(value) {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(number) || number < 0) return null;
  // USD per 1M tokens, rounded to avoid 1.9800000000000002-style artifacts.
  return Math.round(number * 1_000_000 * 1_000_000) / 1_000_000;
}

/**
 * Validate one OpenRouter timed override. Unknown condition keys make the
 * entry unsupported instead of being ignored, so a peak window is never lost.
 * @param {unknown} raw
 */
function parseOpenRouterOverride(raw) {
  if (!isPlainObject(raw)) return { error: "A pricing override is not an object." };
  for (const key of Object.keys(raw)) {
    if (!OPENROUTER_TIME_KEYS.has(key) && !OPENROUTER_PRICE_KEYS.has(key)) {
      return { error: `A time-based pricing override uses unsupported condition "${key}".` };
    }
  }

  const hasStart = Object.prototype.hasOwnProperty.call(raw, "utc_start");
  const hasEnd = Object.prototype.hasOwnProperty.call(raw, "utc_end");
  if (hasStart !== hasEnd) {
    return { error: "A time-based pricing override has an incomplete UTC window." };
  }
  let start = null;
  let end = null;
  if (hasStart) {
    start = parseOpenRouterClock(raw.utc_start);
    end = parseOpenRouterClock(raw.utc_end);
    if (start === null || end === null) {
      return { error: "A time-based pricing override has an invalid UTC clock." };
    }
    if (start === end) {
      return { error: "A time-based pricing override has an empty UTC window." };
    }
  }

  let days = null;
  if (Object.prototype.hasOwnProperty.call(raw, "utc_days")) {
    days = parseOpenRouterDays(raw.utc_days);
    if (days === null) return { error: "A time-based pricing override has invalid UTC weekdays." };
  }

  /** @type {{ input?: number, output?: number, cacheRead?: number, cacheWrite?: number }} */
  const price = {};
  /** @type {[string, "input" | "output" | "cacheRead" | "cacheWrite"][]} */
  const fields = [
    ["prompt", "input"],
    ["completion", "output"],
    ["input_cache_read", "cacheRead"],
    ["input_cache_write", "cacheWrite"],
  ];
  for (const [source, target] of fields) {
    if (!Object.prototype.hasOwnProperty.call(raw, source)) continue;
    const parsed = parsePricePerMillion(raw[source]);
    if (parsed === null) {
      return { error: `A time-based pricing override has an invalid "${source}" price.` };
    }
    price[target] = parsed;
  }

  return { value: { days, start, end, price } };
}

/** @param {OpenRouterWindow} window @param {number} day @param {number} minute */
function openRouterWindowMatches(window, day, minute) {
  if (window.days !== null && !window.days.includes(day)) return false;
  if (window.start === null || window.end === null) return true;
  if (window.start < window.end) return minute >= window.start && minute < window.end;
  // Wrapping window (including end 0 = midnight at the end of the day).
  return minute >= window.start || minute < window.end;
}

/** @param {PriceVector} price @param {PriceVector} base */
function priceMatches(price, base) {
  return (
    Math.abs(price.input - base.input) <= EPSILON &&
    Math.abs(price.output - base.output) <= EPSILON &&
    Math.abs(price.cacheRead - base.cacheRead) <= EPSILON &&
    Math.abs(price.cacheWrite - base.cacheWrite) <= EPSILON
  );
}

/** @param {PriceVector} price @param {PriceVector} base */
function priceFactor(price, base) {
  if (Math.abs(price.input - base.input) > EPSILON) {
    return base.input > 0 ? Math.round((price.input / base.input) * 10_000) / 10_000 : 1;
  }
  let ratio = 1;
  /** @type {("output" | "cacheRead" | "cacheWrite")[]} */
  const keys = ["output", "cacheRead", "cacheWrite"];
  for (const key of keys) {
    if (base[key] > 0) ratio = Math.max(ratio, price[key] / base[key]);
  }
  return Math.round(ratio * 10_000) / 10_000;
}

/** @param {unknown} raw */
function readPriceVector(raw) {
  if (!isPlainObject(raw)) return null;
  const parts = [raw.input, raw.output, raw.cacheRead, raw.cacheWrite];
  if (parts.some((part) => typeof part !== "number" || !Number.isFinite(part) || part < 0)) return null;
  return {
    input: /** @type {number} */ (raw.input),
    output: /** @type {number} */ (raw.output),
    cacheRead: /** @type {number} */ (raw.cacheRead),
    cacheWrite: /** @type {number} */ (raw.cacheWrite),
  };
}

/**
 * Compile an OpenRouter catalog entry (base per-million prices + timed
 * `pricing.overrides`) into the same weekly profile shape as Go rules.
 *
 * OpenRouter documents the time overrides as exhaustive and non-overlapping.
 * Entries missing a time window fall back to the catalog base price. Peak is
 * any window priced above the cheapest scheduled price vector; a multiplier is
 * normalised against that cheapest vector (so uniform ×2 windows read ×2).
 *
 * @param {unknown} entry
 * @returns {BuiltRule & { pricesByFactor?: Record<string, PriceVector> }}
 */
function buildOpenRouterRule(entry) {
  if (!isPlainObject(entry)) return unsupported("OpenRouter pricing entry is not an object.");
  const base = readPriceVector(entry.price);
  if (!base) return unsupported("OpenRouter base prices are missing or invalid.");
  if (!Array.isArray(entry.overrides)) return unsupported("OpenRouter pricing overrides are not a list.");

  /** @type {OpenRouterWindow[]} */
  const windows = [];
  for (const raw of entry.overrides) {
    if (!hasOpenRouterTimeCondition(raw)) continue;
    const parsed = parseOpenRouterOverride(raw);
    if (parsed.error) return unsupported(parsed.error);
    windows.push(/** @type {OpenRouterWindow} */ (parsed.value));
  }
  if (windows.length === 0) {
    return {
      status: "ok",
      profile: new Float64Array(WEEK_MINUTES).fill(1),
      multipliers: [],
      windows: Array.from({ length: 7 }, () => []),
      maxFactor: 1,
      reason: "",
      pricesByFactor: { "1": base },
    };
  }

  /** @type {PriceVector[]} */
  const prices = new Array(WEEK_MINUTES);
  let minPrompt = Infinity;
  /** @type {PriceVector | null} */
  let offpeak = null;

  for (let day = 0; day < 7; day++) {
    for (let minute = 0; minute < DAY_MINUTES; minute++) {
      /** @type {OpenRouterWindow | null} */
      let matched = null;
      for (const window of windows) {
        if (!openRouterWindowMatches(window, day, minute)) continue;
        if (matched !== null) return unsupported("Multiple OpenRouter pricing windows match the same time.");
        matched = window;
      }
      const price = matched
        ? {
            input: matched.price.input ?? base.input,
            output: matched.price.output ?? base.output,
            cacheRead: matched.price.cacheRead ?? base.cacheRead,
            cacheWrite: matched.price.cacheWrite ?? base.cacheWrite,
          }
        : { ...base };
      prices[day * DAY_MINUTES + minute] = price;
      if (price.input < minPrompt - EPSILON) {
        minPrompt = price.input;
        offpeak = { ...price };
      } else if (offpeak && Math.abs(price.input - minPrompt) <= EPSILON && price.output < offpeak.output) {
        offpeak = { ...price };
      }
    }
  }
  if (!offpeak) return unsupported("OpenRouter base prices are invalid.");

  const profile = new Float64Array(WEEK_MINUTES);
  /** @type {Record<string, PriceVector>} */
  const pricesByFactor = { "1": offpeak };
  for (let index = 0; index < WEEK_MINUTES; index++) {
    const price = prices[index];
    const factor = priceFactor(price, offpeak);
    if (factor < 1 - EPSILON) return unsupported("OpenRouter pricing is below the scheduled minimum.");
    profile[index] = factor <= 1 + EPSILON ? 1 : factor;
    const key = String(profile[index]);
    if (pricesByFactor[key]) {
      if (!priceMatches(price, pricesByFactor[key])) {
        return unsupported("OpenRouter pricing windows share a multiplier with different token prices.");
      }
    } else {
      pricesByFactor[key] = price;
    }
  }

  let maxFactor = 1;
  for (let index = 0; index < WEEK_MINUTES; index++) {
    if (profile[index] > maxFactor) maxFactor = profile[index];
  }

  return {
    status: "ok",
    profile,
    multipliers: [],
    windows: peakWindowsFromProfile(profile),
    maxFactor,
    reason: "",
    pricesByFactor,
  };
}

/**
 * @typedef {{ providerName: string, tag: string, price: PriceVector, rule: BuiltRule }} CompiledTimedEndpoint
 * @typedef {{ status: "ok", timed: CompiledTimedEndpoint[], flat: { providerName: string, tag: string }[] } | { status: "unsupported", reason: string, timed: [], flat: [] }} CompiledOpenRouterEndpoints
 * @typedef {{ providerName: string, tag: string, price: PriceVector, rule: BuiltRule, state: Evaluation }} EvaluatedTimedEndpoint
 */

/**
 * Compile each timed endpoint of an OpenRouter model independently.
 * @param {unknown} model
 * @returns {CompiledOpenRouterEndpoints}
 */
function compileOpenRouterEndpoints(model) {
  if (!isPlainObject(model) || !Array.isArray(model.timed) || !Array.isArray(model.flat)) {
    return { status: "unsupported", reason: "OpenRouter endpoint data is malformed.", timed: [], flat: [] };
  }
  const flat = model.flat
    .filter(isPlainObject)
    .map((raw) => ({
      providerName: typeof raw.providerName === "string" && raw.providerName ? raw.providerName : "Endpoint",
      tag: typeof raw.tag === "string" ? raw.tag : "",
    }));

  /** @type {CompiledTimedEndpoint[]} */
  const timed = [];
  for (const raw of model.timed) {
    if (!isPlainObject(raw)) {
      return { status: "unsupported", reason: "An OpenRouter endpoint entry is malformed.", timed: [], flat: [] };
    }
    const providerName = typeof raw.providerName === "string" && raw.providerName ? raw.providerName : "Endpoint";
    const tag = typeof raw.tag === "string" ? raw.tag : providerName;
    const rule = buildOpenRouterRule({ price: raw.price, overrides: raw.overrides });
    if (rule.status !== "ok") {
      return { status: "unsupported", reason: `${providerName}${tag && tag !== providerName ? ` (${tag})` : ""}: ${rule.reason}`, timed: [], flat: [] };
    }
    // Time-window overrides that never change the price are effectively flat.
    // Record them in flat so a model with only such endpoints reports Flat and
    // mixed models list them in the flat-endpoint breakdown.
    if (!hasPeakWindows(rule)) {
      flat.push({ providerName, tag });
      continue;
    }
    timed.push({ providerName, tag, price: /** @type {PriceVector} */ (raw.price), rule });
  }
  return { status: "ok", timed, flat };
}

/**
 * Classify an OpenRouter model at an instant across all listed endpoints.
 * Definite labels are only used when every endpoint agrees; mixed sets produce
 * "possible" states. `nextWindow` is the next span where any timed endpoint is
 * peak (when currently none are) or where no timed endpoint is peak (when some
 * are currently peak).
 * @param {CompiledOpenRouterEndpoints} compiled
 * @param {number} now
 * @param {number} [leadMs]
 */
function classifyOpenRouterEndpoints(compiled, now, leadMs = 3_600_000) {
  if (!compiled || compiled.status !== "ok") {
    return {
      status: "unsupported",
      reason: compiled && compiled.status === "unsupported" ? compiled.reason : "OpenRouter endpoint data is unavailable.",
    };
  }
  const timed = compiled.timed.map((endpoint) => ({
    ...endpoint,
    state: evaluate(endpoint.rule, now),
  }));
  const flat = compiled.flat;
  const timedCount = timed.length;
  const total = timedCount + flat.length;

  if (total === 0 || timedCount === 0) {
    return {
      status: "ok",
      kind: "flat",
      timed,
      flat,
      total,
      timedCount,
      anyPeakNow: false,
      nextWindow: null,
      alignedNext: false,
      factors: [],
      factor: null,
      allEndpointsPeak: false,
    };
  }

  const aggregateProfile = new Float64Array(WEEK_MINUTES);
  let aggregateMax = 1;
  for (let index = 0; index < WEEK_MINUTES; index++) {
    let max = 1;
    for (const endpoint of timed) {
      if (endpoint.rule.status !== "ok") return { status: "unsupported", reason: "OpenRouter endpoint pricing is unsupported." };
      const value = endpoint.rule.profile[index];
      if (value > max) max = value;
    }
    aggregateProfile[index] = max;
    if (max > aggregateMax) aggregateMax = max;
  }
  /** @type {BuiltRule} */
  const aggregateRule = {
    status: "ok",
    profile: aggregateProfile,
    multipliers: [],
    windows: peakWindowsFromProfile(aggregateProfile),
    maxFactor: aggregateMax,
    reason: "",
  };
  const nextWindow = nextOppositeWindow(aggregateRule, now);
  const alignedNext =
    nextWindow !== null &&
    nextWindow.peak &&
    flat.length === 0 &&
    timed.every((endpoint) => {
      const own = nextOppositeWindow(endpoint.rule, now);
      return own !== null && own.peak && own.start === nextWindow.start && own.end === nextWindow.end;
    });

  const peakEndpoints = timed.filter((endpoint) => endpoint.state.peak);
  const anyPeakNow = peakEndpoints.length > 0;
  const allTimedPeak = peakEndpoints.length === timedCount;
  const allEndpointsPeak = allTimedPeak && flat.length === 0;
  const factors = Array.from(new Set(peakEndpoints.map((endpoint) => endpoint.state.factor))).sort((a, b) => a - b);

  /** @type {"flat" | "all-peak-same" | "all-peak-varies" | "mixed" | "soon" | "possible-soon" | "offpeak"} */
  let kind;
  if (allEndpointsPeak && factors.length === 1) kind = "all-peak-same";
  else if (allEndpointsPeak) kind = "all-peak-varies";
  else if (anyPeakNow) kind = "mixed";
  else if (nextWindow && nextWindow.peak && nextWindow.start - now <= leadMs) {
    kind = alignedNext ? "soon" : "possible-soon";
  } else {
    kind = "offpeak";
  }

  return {
    status: "ok",
    kind,
    timed,
    flat,
    total,
    timedCount,
    anyPeakNow,
    nextWindow,
    alignedNext,
    factors,
    factor: kind === "all-peak-same" ? factors[0] : null,
    allEndpointsPeak,
  };
}

module.exports = {
  MINUTE_MS,
  WEEK_MINUTES,
  buildOpenRouterRule,
  buildRule,
  classifyOpenRouterEndpoints,
  compileOpenRouterEndpoints,
  conditionSupported,
  evaluate,
  evaluateCondition,
  factorAt,
  formatWindows,
  hasOpenRouterTimeCondition,
  hasPeakWindows,
  nextOppositeWindow,
  nextTransition,
  parseClock,
  parseDay,
  parseOpenRouterClock,
  parseOpenRouterOverride,
};
