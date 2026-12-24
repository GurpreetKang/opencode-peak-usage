// Host-agnostic Peak Usage presentation helpers shared by the Desktop GUI and
// TUI parts. Pure text/state formatting; no host UI or storage APIs.
import * as schedule from "./schedule.js";
import { formatFactor, formatRemaining, formatUsd } from "./catalog.js";
import { OFFPEAK_LEAD_MS } from "./engine.js";
import type {
  DetailLine,
  DetailTone,
  DisplayWindow,
  EndpointRow,
  PillView,
  PriceVector,
  ToastContent,
  WindowDisplay,
} from "./types.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];


function defaultFormatDate(ms: number, style: "monthDayTime" | "time") {
  const date = new Date(ms);
  if (style === "time") {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}


function createPresenter(options: { formatDate?: (ms: number, style: "monthDayTime" | "time") => string } = {}) {
  const formatDate = options.formatDate || defaultFormatDate;

  
  function formatLocal(ms: number) {
    try {
      return formatDate(ms, "monthDayTime");
    } catch {
      return defaultFormatDate(ms, "monthDayTime");
    }
  }

  
  function formatLocalStyled(ms: number, style: "monthDayTime" | "time") {
    try {
      return formatDate(ms, style);
    } catch {
      return defaultFormatDate(ms, style);
    }
  }

  
  function formatUtc(ms: number) {
    const date = new Date(ms);
    const hours = String(date.getUTCHours()).padStart(2, "0");
    const minutes = String(date.getUTCMinutes()).padStart(2, "0");
    return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()} ${hours}:${minutes} UTC`;
  }

  
  function utcClock(ms: number) {
    const date = new Date(ms);
    return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  }

  
  function formatUtcRange(start: number, end: number) {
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

  
  function formatLocalRange(start: number, end: number) {
    const from = new Date(start);
    const to = new Date(end);
    const sameDay =
      from.getFullYear() === to.getFullYear() &&
      from.getMonth() === to.getMonth() &&
      from.getDate() === to.getDate();
    if (sameDay) {
      return `${formatLocal(start)} – ${formatLocalStyled(end, "time")}`;
    }
    return `${formatLocal(start)} – ${formatLocal(end)}`;
  }

  
  function windowRangeText(start: number, end: number) {
    return `${formatLocalRange(start, end)} (${formatUtcRange(start, end)})`;
  }

  
  function displayName(info: any) {
    const model = info.model;
    if (model && model.name && model.name !== model.modelId) return model.name;
    if (info.modelEntry && info.modelEntry.name) return info.modelEntry.name;
    if (info.source && info.source.kind === "openrouter" && info.cacheEntry && info.cacheEntry.data && info.cacheEntry.data.name) {
      return info.cacheEntry.data.name;
    }
    return model ? model.modelId : "Peak Usage";
  }

  
  function windowText(window: { start: number, end: number, peak: boolean }, now: number, label: string) {
    if (!window) return null;
    const starts = formatRemaining(window.start - now);
    const lasts = formatRemaining(window.end - window.start);
    return {
      heading: "Next window",
      summary: `${label} · starts in ${starts} · lasts ${lasts}`,
      range: windowRangeText(window.start, window.end),
    };
  }

  
  function windowToastText(window: { start: number, end: number, peak: boolean }, now: number, label: string) {
    return `${label} starts in ${formatRemaining(window.start - now)} and lasts ${formatRemaining(window.end - window.start)} — ${windowRangeText(window.start, window.end)}.`;
  }

  
  function nextWindowText(info: any, now: number) {
    const window = schedule.nextOppositeWindow(info.rule, now);
    if (!window) return null;
    return windowText(window, now, window.peak ? "Next peak window" : "Next off-peak window");
  }

  
  function nextChangeText(info: any, now: number) {
    const next = info.state.next;
    if (!next) return "No schedule change is listed for this model.";
    const relative = formatRemaining(next.at - now);
    const when = `${formatLocal(next.at)} (${formatUtc(next.at)})`;
    if (next.kind === "peak-end") return `Peak pricing ends in ${relative} — ${when}.`;
    if (next.kind === "peak-start") return `Peak pricing starts in ${relative} — ${when}.`;
    return `Rate changes from ${formatFactor(next.fromFactor)} to ${formatFactor(next.factor)} in ${relative} — ${when}.`;
  }

  
  function ageText(ms: number) {
    if (ms < 60_000) return "checked just now";
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 60) return `checked ${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    return `checked ${hours}h ${minutes % 60}m ago`;
  }

  
  function scheduledTitle(info: any, now: number) {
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

  
  function unknownTitle(info: any) {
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

  
  function openRouterStateText(plan: any) {
    if (plan.kind === "all-peak-same") return `Peak usage ${formatFactor(plan.factor)}`;
    if (plan.kind === "all-peak-varies") return "Peak usage varies";
    if (plan.kind === "mixed") return "Peak usage possible";
    return "Off-peak";
  }

  
  function openRouterStateDetail(plan: any) {
    const peakCount = plan.timed.filter((ep: any) => ep.state.peak).length;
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

  
  function openRouterWindowHeading(plan: any) {
    if (!plan.nextWindow) return "Next window";
    if (plan.anyPeakNow) {
      return plan.kind === "mixed" ? "Next all-off-peak window" : "Next off-peak window";
    }
    return plan.alignedNext ? "Next peak window" : "Next possible peak window";
  }

  
  function openRouterNextWindowText(plan: any, now: number) {
    if (!plan.nextWindow) return null;
    return windowText(plan.nextWindow, now, openRouterWindowHeading(plan));
  }

  
  function openRouterWindowToast(plan: any, now: number) {
    if (!plan.nextWindow) return "";
    const heading = openRouterWindowHeading(plan);
    return ` ${windowToastText(plan.nextWindow, now, heading)}`;
  }

  
  function openRouterTitle(info: any, now: number) {
    const plan = info.plan;
    let text = `${displayName(info)}: ${openRouterStateText(plan)} on OpenRouter. ${openRouterStateDetail(plan)}`;
    if (plan.nextWindow) {
      text += ` ${openRouterWindowHeading(plan)} starts in ${formatRemaining(plan.nextWindow.start - now)} (${formatUtc(plan.nextWindow.start)}).`;
    }
    return text;
  }

  
  function endpointCurrentPrice(endpoint: any) {
    const levels = endpoint.rule.pricesByFactor || {};
    const key = String(endpoint.state.factor);
    return levels[key] || levels[endpoint.state.peak ? String(endpoint.rule.maxFactor) : "1"] || endpoint.price;
  }

  
  function rateLine(label: string, price: any) {
    const parts = [
      `Input ${formatUsd(price.input)}`,
      `Cached input ${formatUsd(price.cacheRead)}`,
      `Output ${formatUsd(price.output)}`,
    ];
    if (price.cacheWrite > 0) parts.push(`Cache write ${formatUsd(price.cacheWrite)}`);
    return `${label}: ${parts.join(" · ")} per 1M tokens`;
  }

  
  function scaledPrice(price: any, factor: number) {
    return {
      input: price.input * factor,
      output: price.output * factor,
      cacheRead: price.cacheRead * factor,
      cacheWrite: price.cacheWrite * factor,
    };
  }

  
  function pricesFor(info: any) {
    const offpeak = info.modelEntry.price;
    return {
      offpeak,
      peak: scaledPrice(offpeak, info.rule.maxFactor),
      current: scaledPrice(offpeak, info.state.factor),
    };
  }

  
  function openRouterEndpointRows(plan: any) {
    
    const rows: { key: string, stateLine: string, rateLine: string, windowsLine: string }[] = [];
    for (let index = 0; index < plan.timed.length; index++) {
      const endpoint = plan.timed[index];
      const redundantTag = endpoint.tag.toLowerCase() === endpoint.providerName.toLowerCase();
      const tag = endpoint.tag && !redundantTag ? ` · ${endpoint.tag}` : "";
      const status = endpoint.state.peak
        ? `Peak ${formatFactor(endpoint.state.factor)} now`
        : "Off-peak now";
      rows.push({
        key: `endpoint-${index}`,
        stateLine: `${endpoint.providerName}${tag} — ${status}`,
        rateLine: rateLine("Now", endpointCurrentPrice(endpoint)),
        windowsLine: `Peak windows: ${schedule.formatWindows(endpoint.rule)}`,
      });
    }
    return rows;
  }

  
  function flatEndpointsLine(plan: any) {
    if (plan.flat.length === 0) return "";
    const names = Array.from(new Set(plan.flat.map((item: any) => item.providerName)));
    return `Flat endpoints (${plan.flat.length})${names.length ? `: ${names.join(", ")}` : ""}`;
  }

  
  function freshnessText(entry: any, now: number) {
    if (!entry.fetchedAt) return "";
    return ageText(Math.max(0, now - entry.fetchedAt));
  }

  
  function sourceNotes(info: any, now: number) {
    
    const notes: { key: string, text: string, tone: "weak" | "danger" }[] = [];
    const source = info.source;
    const entry = info.cacheEntry;
    if (!source || !entry) return notes;
    if (entry.data) {
      notes.push({
        key: "source",
        text: `Source: ${source.label} ${source.kind === "openrouter" ? "endpoint catalog" : "model catalog"} · ${freshnessText(entry, now)}`,
        tone: "weak",
      });
    }
    if (entry.fetching) {
      notes.push({ key: "refreshing", text: "Refreshing pricing…", tone: "weak" });
    }
    if (entry.lastError) {
      notes.push({
        key: "error",
        text: `Refresh failed: ${entry.lastError}${entry.data ? " Showing the last known catalog." : ""}`,
        tone: "danger",
      });
    }
    return notes;
  }

  /** Off-peak is a quiet cue: show the green pill only when the next peak window begins within an hour. Further out, keep the pill hidden. */
  function isOffpeakPillVisible(info: any, now: number) {
    if (info.kind !== "scheduled" || info.state.peak) return false;
    const nextPeak = schedule.nextOppositeWindow(info.rule, now);
    if (!nextPeak || !nextPeak.peak) return false;
    const remaining = nextPeak.start - now;
    return remaining >= 0 && remaining <= OFFPEAK_LEAD_MS;
  }

  
  function pillFor(info: any, now: number): { label: string, tone: "warning" | "success", title: string } | null {
    if (info.kind === "unknown") {
      return {
        label: "Peak usage unknown",
        tone: "warning",
        title: unknownTitle(info),
      };
    }
    if (info.kind === "openrouter") {
      const plan = info.plan;
      const title = openRouterTitle(info, now);
      if (plan.kind === "all-peak-same") {
        return { label: `Peak usage ${formatFactor(plan.factor)}`, tone: "warning", title };
      }
      if (plan.kind === "all-peak-varies") {
        return { label: "Peak usage varies", tone: "warning", title };
      }
      if (plan.kind === "mixed") {
        return { label: "Peak usage possible", tone: "warning", title };
      }
      if (plan.kind === "soon") {
        return { label: "Peak Usage Soon", tone: "success", title };
      }
      if (plan.kind === "possible-soon") {
        return { label: "Peak usage possible soon", tone: "warning", title };
      }
      return null;
    }
    if (info.kind !== "scheduled") return null;
    const peak = info.state.peak;
    if (!peak && !isOffpeakPillVisible(info, now)) return null;
    return {
      label: peak ? `Peak usage ${formatFactor(info.state.factor)}` : "Peak Usage Soon",
      tone: peak ? "warning" : "success",
      title: scheduledTitle(info, now),
    };
  }

  /** Toast content for commands/diagnostics. */
  function toastFor(info: any, now: number): { title: string, description: string, variant: "error" | "default", tone: "error" | "warning" | "success" | "info" } {
    if (info.kind === "unknown") {
      return {
        title: "Peak usage unknown",
        description: `${displayName(info)} peak pricing is unknown because the ${info.source.label} catalog could not be refreshed: ${info.cacheEntry.lastError}.`,
        variant: "error",
        tone: "error",
      };
    }
    if (info.kind === "openrouter") {
      const plan = info.plan;
      let title = "Off-peak pricing";
      let tone =  ("info" as "warning" | "success" | "info");
      if (plan.kind === "all-peak-same") {
        title = `Peak usage ${formatFactor(plan.factor)}`;
        tone = "warning";
      } else if (plan.kind === "all-peak-varies") {
        title = "Peak usage varies";
        tone = "warning";
      } else if (plan.kind === "mixed") {
        title = "Peak usage possible";
        tone = "warning";
      } else if (plan.kind === "soon") {
        title = "Peak Usage Soon";
        tone = "success";
      } else if (plan.kind === "possible-soon") {
        title = "Peak usage possible soon";
        tone = "warning";
      }
      return {
        title,
        description: `${displayName(info)} on OpenRouter: ${openRouterStateDetail(plan)}${openRouterWindowToast(plan, now)}`,
        variant: "default",
        tone,
      };
    }
    if (info.kind === "scheduled") {
      const name = displayName(info);
      const peak = info.state.peak;
      const title = peak ? `Peak usage ${formatFactor(info.state.factor)}` : "Off-peak pricing";
      const detail = peak
        ? `${name} is billed at peak rates (${formatFactor(info.state.factor)} the off-peak prices) on ${info.source.label}. ${nextChangeText(info, now)}`
        : `${name} is billed at off-peak rates on ${info.source.label}. ${nextChangeText(info, now)}`;
      return {
        title,
        description: detail,
        variant: "default",
        tone: peak ? "warning" : "info",
      };
    }
    if (info.kind === "no-catalog") {
      return {
        title: `${info.source.label} pricing unavailable`,
        description: info.cacheEntry.lastError
          ? `Could not load the ${info.source.label} catalog: ${info.cacheEntry.lastError}`
          : `The ${info.source.label} catalog has not loaded yet.`,
        variant: "error",
        tone: "error",
      };
    }
    if (info.kind === "no-model") {
      return {
        title: "No model selected",
        description: "Select an OpenCode Go or OpenRouter model to check peak pricing.",
        variant: "default",
        tone: "info",
      };
    }
    if (info.kind === "unsupported-provider") {
      return {
        title: "OpenCode Go & OpenRouter only",
        description:
          "The selected model is not an OpenCode Go or OpenRouter model. Peak Usage appears only for time-priced models from those providers.",
        variant: "default",
        tone: "info",
      };
    }
    if (info.kind === "unknown-model") {
      return {
        title: "No Go pricing found",
        description: `${info.model.providerId}/${info.model.modelId} is not listed in the current OpenCode Go catalog.`,
        variant: "default",
        tone: "info",
      };
    }
    if (info.kind === "flat") {
      return {
        title: "Flat pricing",
        description:
          info.source.kind === "openrouter"
            ? `${displayName(info)} has no time-based peak/off-peak pricing across its listed OpenRouter endpoints.`
            : `${displayName(info)} has no peak/off-peak rates in the OpenCode Go catalog.`,
        variant: "default",
        tone: "info",
      };
    }
    return {
      title: "Peak schedule unavailable",
      description: `${displayName(info)} has ${info.source.label} pricing rules this plugin cannot evaluate: ${info.rule.reason}`,
      variant: "default",
      tone: "info",
    };
  }

  

  
  function pushWindowLines(lines: DetailLine[], windowTextValue: any) {
    if (!windowTextValue) return;
    lines.push({ text: windowTextValue.heading, kind: "subheading" });
    lines.push({ text: windowTextValue.summary });
    lines.push({ text: windowTextValue.range, kind: "weak" });
  }

  
  function pushEndpointLines(lines: DetailLine[], plan: any) {
    const rows = openRouterEndpointRows(plan);
    if (rows.length > 0) {
      lines.push({ text: "Timed endpoints", kind: "subheading" });
      for (const row of rows) {
        lines.push({ text: row.stateLine });
        lines.push({ text: row.rateLine, kind: "weak" });
        lines.push({ text: row.windowsLine, kind: "weak" });
      }
    }
    const flat = flatEndpointsLine(plan);
    if (flat) lines.push({ text: flat, kind: "weak" });
  }

  /** Structured detail content for the TUI dialog (mirrors the GUI popover). */
  function detailFor(info: any, now: number) {
    
    const lines: DetailLine[] = [];
    const hasSourceHeader = info.kind === "scheduled" || info.kind === "openrouter" || info.kind === "unknown";
    const title = hasSourceHeader
      ? `${info.source.label} pricing`
      : info.source
        ? `${info.source.label} pricing`
        : "Peak Usage";
    
    let subtitle: string | null = null;
    if (hasSourceHeader) {
      subtitle = `${displayName(info)} · ${info.model.providerId}/${info.model.modelId}`;
    } else if (info.model) {
      subtitle = `${info.model.providerId}/${info.model.modelId}`;
    }

    if (info.kind === "scheduled") {
      const peak = info.state.peak;
      const prices = pricesFor(info);
      lines.push({ text: "Current billing", kind: "subheading" });
      lines.push({
        text: peak ? `Peak usage ${formatFactor(info.state.factor)}` : "Off-peak",
        kind: "value",
        tone: peak ? "warning" : "success",
      });
      lines.push({
        text: peak
          ? `Requests now use peak token prices (${formatFactor(info.state.factor)} the off-peak rates) against your Go usage allowance.`
          : "Requests now use the off-peak token prices. Bring your next prompt in before peak pricing starts to avoid the higher rate.",
      });
      pushWindowLines(lines, nextWindowText(info, now));
      lines.push({ text: "Rates per 1M tokens", kind: "subheading" });
      lines.push({ text: rateLine("Off-peak", prices.offpeak) });
      lines.push({ text: rateLine(`Peak ${formatFactor(info.rule.maxFactor)}`, prices.peak) });
      lines.push({ text: "Schedule", kind: "subheading" });
      lines.push({ text: `Peak windows: ${schedule.formatWindows(info.rule)}` });
    } else if (info.kind === "openrouter") {
      const plan = info.plan;
      const stateText = openRouterStateText(plan);
      const peakish = stateText !== "Off-peak";
      lines.push({ text: "Current billing", kind: "subheading" });
      lines.push({ text: stateText, kind: "value", tone: peakish ? "warning" : "success" });
      lines.push({ text: openRouterStateDetail(plan) });
      pushWindowLines(lines, openRouterNextWindowText(plan, now));
      pushEndpointLines(lines, plan);
      lines.push({
        text: "OpenRouter routing decides which listed endpoint bills each request; pinned or routing preferences can narrow the eligible set.",
        kind: "weak",
      });
    } else if (info.kind === "unknown") {
      const cached = info.cached;
      lines.push({ text: "Current billing", kind: "subheading" });
      lines.push({ text: "Peak usage unknown", kind: "value", tone: "warning" });
      lines.push({
        text: `The ${info.source.label} pricing catalog could not be refreshed: ${info.cacheEntry.lastError}. A current peak or off-peak verdict is not available.`,
      });
      if (cached.kind === "scheduled") {
        const prices = pricesFor(cached);
        lines.push({ text: "Last known cached pricing", kind: "subheading" });
        lines.push({ text: cached.state.peak ? `Peak usage ${formatFactor(cached.state.factor)}` : "Off-peak" });
        pushWindowLines(lines, nextWindowText(cached, now));
        lines.push({ text: rateLine("Off-peak", prices.offpeak) });
        lines.push({ text: rateLine(`Peak ${formatFactor(cached.rule.maxFactor)}`, prices.peak) });
        lines.push({ text: `Peak windows: ${schedule.formatWindows(cached.rule)}` });
      } else if (cached.kind === "openrouter") {
        lines.push({ text: "Last known cached pricing", kind: "subheading" });
        lines.push({ text: openRouterStateText(cached.plan) });
        pushWindowLines(lines, openRouterNextWindowText(cached.plan, now));
        pushEndpointLines(lines, cached.plan);
      } else if (cached.kind === "flat") {
        lines.push({ text: "Last known cached pricing", kind: "subheading" });
        lines.push({ text: "Last known catalog data had no time-based peak/off-peak pricing for this model." });
      } else if (cached.kind === "unknown-model") {
        lines.push({ text: "Last known cached pricing", kind: "subheading" });
        lines.push({ text: "The last known Go catalog did not list this model." });
      } else if (cached.kind === "unsupported") {
        lines.push({ text: "Last known cached pricing", kind: "subheading" });
        lines.push({ text: `The last known catalog had rules this plugin cannot evaluate: ${cached.rule.reason}` });
      }
    } else {
      // Unavailable states mirror the GUI unavailable popover.
      if (info.kind === "no-model") lines.push({ text: "No model is selected in this composer." });
      else if (info.kind === "unsupported-provider") {
        lines.push({ text: "The selected model is not an OpenCode Go or OpenRouter model." });
      } else if (info.kind === "no-catalog") {
        lines.push({ text: `The ${info.source.label} pricing catalog has not loaded yet.` });
      } else if (info.kind === "unknown-model") {
        lines.push({ text: `${displayName(info)} is not listed in the current OpenCode Go pricing catalog.` });
      } else if (info.kind === "flat") {
        lines.push({
          text:
            info.source.kind === "openrouter"
              ? `${displayName(info)} has no time-based peak/off-peak pricing across its listed OpenRouter endpoints.`
              : `${displayName(info)} has a flat Go price with no peak/off-peak windows.`,
        });
      } else {
        lines.push({
          text: `${displayName(info)} has ${info.source.label} pricing rules this plugin cannot evaluate: ${info.rule.reason}`,
        });
      }
    }

    for (const note of sourceNotes(info, now)) {
      lines.push({ text: note.text, kind: "weak", tone: note.tone === "danger" ? "danger" : "weak" });
    }
    lines.push({ text: "Run /peak-usage to refresh pricing.", kind: "weak" });
    return { title, subtitle, lines };
  }

  return {
    formatLocal,
    formatUtc,
    formatUtcRange,
    formatLocalRange,
    windowRangeText,
    displayName,
    windowText,
    windowToastText,
    nextWindowText,
    nextChangeText,
    scheduledTitle,
    unknownTitle,
    openRouterStateText,
    openRouterStateDetail,
    openRouterWindowHeading,
    openRouterNextWindowText,
    openRouterWindowToast,
    openRouterTitle,
    endpointCurrentPrice,
    rateLine,
    pricesFor,
    openRouterEndpointRows,
    flatEndpointsLine,
    freshnessText,
    sourceNotes,
    isOffpeakPillVisible,
    pillFor,
    toastFor,
    detailFor,
  };
}

export { createPresenter, defaultFormatDate };
