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
// refreshed lazily with a 10-minute TTL and 60-second failure retry gate. The
// host-agnostic cache/evaluation lives in ./engine.js and text formatting in
// ./present.js so the TUI part uses the same behavior.

"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const { formatFactor } = require("./shared/catalog.js");
const { formatWindows } = require("./shared/schedule.js");
const { MINUTE_GUARD_MS, MINUTE_MS, SOURCE_DEFS, createEngine } = require("./shared/engine.js");
const { createPresenter } = require("./shared/present.js");

const ICON = "peak-usage:clock";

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

  let lastSignature = "";
  let disposed = false;

  function nowMs() {
    try {
      const value = System.Now();
      if (typeof value === "number" && Number.isFinite(value)) return value;
    } catch {}
    return Date.now();
  }

  const presenter = createPresenter({
    formatDate: (ms, style) => I18n.Date(ms, style),
  });

  /** @type {Map<string, any>} */
  const storeHandles = new Map(SOURCE_DEFS.map((def) => [def.storeName, Store.Value(def.storeName, null)]));

  const engine = createEngine({
    now: nowMs,
    fetchAsync: (request) => Http.FetchAsync(request),
    readStore: (name) => {
      try {
        const handle = storeHandles.get(name);
        return handle ? handle.Get() : null;
      } catch {
        return null;
      }
    },
    writeStore: (name, value) => {
      const handle = storeHandles.get(name);
      if (handle) handle.Set(value);
    },
    onChange: () => invalidate(),
  });

  /**
   * @typedef {{ providerId: string, modelId: string, name: string }} ResolvedModel
   * @typedef {{ kind: "no-model" }
   *   | { kind: "unsupported-provider", model: ResolvedModel }
   *   | { kind: "no-catalog", model: ResolvedModel, source: any, cacheEntry: any }
   *   | { kind: "unknown", model: ResolvedModel, source: any, cacheEntry: any, cached: any }
   *   | { kind: "unknown-model", model: ResolvedModel, source: any, cacheEntry: any }
   *   | { kind: "flat", model: ResolvedModel, source: any, cacheEntry: any, modelEntry?: any, rule?: any }
   *   | { kind: "unsupported", model: ResolvedModel, source: any, cacheEntry: any, rule: { reason: string } }
   *   | { kind: "scheduled", model: ResolvedModel, source: any, cacheEntry: any, modelEntry: any, rule: any, state: any }
   *   | { kind: "openrouter", model: ResolvedModel, source: any, cacheEntry: any, plan: any }} ModelStatus
   */

  const displayName = presenter.displayName;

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

  /**
   * @param {string} [sessionId]
   * @param {number} [now]
   * @returns {ModelStatus}
   */
  function currentStatus(sessionId, now = nowMs()) {
    const model = resolveModel(sessionId);
    if (!model) return { kind: "no-model" };
    return /** @type {ModelStatus} */ (engine.statusForModel(model, now));
  }

  /**
   * @param {{ heading: string, summary: string, range: string } | null} text
   */
  function windowNodesFromText(text) {
    if (!text) return [];
    return [
      ui.text(text.heading, {
        key: "next-window-heading",
        size: 11,
        weight: "semibold",
        color: "text-weak",
      }),
      ui.text(text.summary, {
        key: "next-window-summary",
        size: 12,
        wrap: true,
      }),
      ui.text(text.range, {
        key: "next-window-range",
        size: 12,
        color: "text-weak",
        wrap: true,
      }),
    ];
  }

  /** @param {any} info @param {number} now */
  function nextWindowNodes(info, now) {
    return windowNodesFromText(presenter.nextWindowText(info, now));
  }

  // ---- OpenRouter endpoint-aware presentation ------------------------------

  /** @param {any} plan @param {number} now */
  function openRouterWindowNodes(plan, now) {
    return windowNodesFromText(presenter.openRouterNextWindowText(plan, now));
  }

  /** @param {any} plan */
  function openRouterEndpointNodes(plan) {
    /** @type {any[]} */
    const nodes = [];
    const rows = presenter.openRouterEndpointRows(plan);
    if (rows.length > 0) {
      nodes.push(
        ui.text("Timed endpoints", {
          key: "endpoints-heading",
          size: 11,
          weight: "semibold",
          color: "text-weak",
        }),
      );
      for (const row of rows) {
        nodes.push(
          ui.text(row.stateLine, {
            key: `${row.key}-state`,
            size: 12,
            wrap: true,
          }),
          ui.text(row.rateLine, {
            key: `${row.key}-rates`,
            size: 11,
            color: "text-weak",
            wrap: true,
          }),
          ui.text(row.windowsLine, {
            key: `${row.key}-windows`,
            size: 11,
            color: "text-weak",
            wrap: true,
          }),
        );
      }
    }
    const flat = presenter.flatEndpointsLine(plan);
    if (flat) {
      nodes.push(
        ui.text(flat, {
          key: "flat-endpoints",
          size: 11,
          color: "text-weak",
          wrap: true,
        }),
      );
    }
    return nodes;
  }

  /** @param {any} info */
  function unknownTitleFor(info) {
    return presenter.unknownTitle(info);
  }

  /** @param {any} info */
  function titleFor(info) {
    return presenter.scheduledTitle(info, nowMs());
  }

  /** @param {any} info @param {number} now */
  function openRouterTitleFor(info, now) {
    return presenter.openRouterTitle(info, now);
  }

  /** @param {string} label @param {any} price */
  function rateLine(label, price) {
    return presenter.rateLine(label, price);
  }

  /** @param {any} info */
  function pricesFor(info) {
    return presenter.pricesFor(info);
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
    return presenter.sourceNotes(info, nowMs()).map((note) =>
      ui.text(note.text, {
        key: note.key,
        size: 11,
        color: note.tone === "danger" ? "status-danger" : "text-weak",
        wrap: true,
      }),
    );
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
          if (info && info.source && info.model) void engine.refreshEntry(info.source, info.model);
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
      ui.text(`Peak windows: ${formatWindows(info.rule)}`, {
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
    const stateText = presenter.openRouterStateText(plan);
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
      ui.text(presenter.openRouterStateDetail(plan), { key: "billing-detail", size: 13, wrap: true }),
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
        ui.text(`Peak windows: ${formatWindows(cached.rule)}`, {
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
        ui.text(presenter.openRouterStateText(cached.plan), {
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

  function buildSignature() {
    const now = nowMs();
    const info = currentStatus(undefined, now);
    /** @type {string} */
    let stateKey = info.kind;
    if (info.kind === "scheduled") {
      const next = info.state.next;
      const visible = info.state.peak || presenter.isOffpeakPillVisible(info, now);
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

  function maybeRefresh() {
    const model = resolveModel();
    if (!model) return;
    engine.maybeRefresh(model);
  }

  /**
   * @param {string} sessionId
   * @returns {any}
   */
  function showComposerPill(sessionId) {
    const now = nowMs();
    const info = currentStatus(sessionId, now);
    const pill = presenter.pillFor(info, now);
    if (!pill) return null;
    return {
      label: pill.label,
      icon: ICON,
      tone: pill.tone,
      title: pill.title,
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
    const toast = presenter.toastFor(info, nowMs());
    /** @type {any} */
    const spec = {
      title: toast.title,
      description: toast.description,
      icon: ICON,
      variant: toast.variant,
    };
    if (info.kind === "scheduled" || info.kind === "openrouter") spec.duration = 8;
    Toast.Show(spec);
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
        await engine.refreshEntry(before.source, before.model);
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
