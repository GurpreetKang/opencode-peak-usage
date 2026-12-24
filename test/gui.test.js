// Local-range formatting compares local calendar dates. Pin the test process to
// UTC so assertions do not depend on the test runner's timezone.
process.env.TZ = "UTC";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

const C = require("../gui/shared/catalog.js");

// ---- host module mocks -----------------------------------------------------

function makeUiNode(type, args) {
  if (type === "text") {
    return { type, content: args[0], props: args[1] || {} };
  }
  if (type === "col" || type === "row") {
    return { type, props: args[0] || {}, children: (args[1] || []).flat(Infinity) };
  }
  return { type, props: args[0] || {}, args };
}

const uiMock = new Proxy(
  {},
  {
    get(_target, property) {
      return (...args) => makeUiNode(String(property), args);
    },
  },
);

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === "@opencode/plugin") {
    return { defineWindow: (setup) => setup };
  }
  if (request === "@opencode/ui") {
    return uiMock;
  }
  return originalLoad.call(this, request, parent, isMain);
};
const setup = require(path.join(__dirname, "..", "gui", "init.js"));
Module._load = originalLoad;

// ---- fake host -------------------------------------------------------------

const WEEKDAY_PEAK = [
  {
    when: {
      utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
      any: [
        { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
        { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
      ],
    },
    factor: 2,
  },
];

const samplePayload = {
  data: [
    {
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash 1214",
      canonical_id: "deepseek/deepseek-v4.1-flash-1214",
      cost: {
        text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } },
        multipliers: WEEKDAY_PEAK,
      },
    },
    {
      id: "deepseek-v4-pro",
      name: "DeepSeek V4 Pro",
      cost: {
        text: { input: { price: 0.66, cache: { read: 0.022 } }, output: { price: 1.98 } },
        multipliers: WEEKDAY_PEAK,
      },
    },
    {
      id: "glm-5.3",
      name: "GLM-5.3",
      cost: { text: { input: { price: 1.4, cache: { read: 0.26 } }, output: { price: 4.4 } } },
    },
    {
      id: "future-model",
      name: "Future Model",
      cost: {
        text: { input: { price: 1, cache: { read: 0.1 } }, output: { price: 2 } },
        multipliers: [{ when: { holiday: "CN" }, factor: 2 }],
      },
    },
  ],
};

const minimaxOverrides = [
  {
    utc_start: 1500,
    utc_end: 100,
    prompt: "0.000000075",
    completion: "0.0000003",
    input_cache_read: "0.0000000075",
  },
  {
    utc_start: 100,
    utc_end: 1500,
    prompt: "0.00000015",
    completion: "0.0000006",
    input_cache_read: "0.000000015",
  },
];

const minimaxTimedEndpoint = {
  provider_name: "Minimax",
  tag: "minimax",
  pricing: {
    prompt: "0.00000015",
    completion: "0.0000006",
    input_cache_read: "0.000000015",
    overrides: minimaxOverrides,
  },
};

const minimaxFlatModelRun = {
  provider_name: "ModelRun",
  tag: "modelrun/fp4",
  pricing: { prompt: "0.00000009", completion: "0.00000045", input_cache_read: "0.0000000075" },
};

const minimaxFlatVenice = {
  provider_name: "Venice",
  tag: "venice",
  pricing: { prompt: "0.0000000975", completion: "0.00000039", input_cache_read: "0.00000000975" },
};

// Every endpoint agrees: definitive peak / Peak Usage Soon labels.
const minimaxAllTimedPayload = {
  data: {
    id: "minimax/minimax-m3.1-flash",
    name: "MiniMax: MiniMax M3.1 Flash",
    endpoints: [
      minimaxTimedEndpoint,
      { ...minimaxTimedEndpoint, provider_name: "Minimax Backup", tag: "minimax-backup" },
    ],
  },
};

// One timed endpoint plus flat endpoints: "possible" labels.
const minimaxMixedPayload = {
  data: {
    id: "minimax/minimax-m3.1-flash",
    name: "MiniMax: MiniMax M3.1 Flash",
    endpoints: [minimaxFlatModelRun, minimaxTimedEndpoint, minimaxFlatVenice],
  },
};

const gptFlatPayload = {
  data: {
    id: "openai/gpt-6",
    name: "OpenAI: GPT-6",
    endpoints: [
      {
        provider_name: "OpenAI",
        tag: "openai",
        pricing: { prompt: "0.000002", completion: "0.00001" },
      },
    ],
  },
};

const futureFlatPayload = {
  data: {
    id: "some/future-model",
    name: "Future Model",
    endpoints: [],
  },
};

function endpointCacheFor(payload, modelId, fetchedAt) {
  const model = C.parseOpenRouterEndpointCatalog(payload, modelId);
  assert.ok(model, `fixture must parse for ${modelId}`);
  return {
    version: 1,
    models: {
      [modelId]: {
        fetchedAt,
        id: model.id,
        name: model.name,
        timed: model.timed,
        flat: model.flat,
      },
    },
  };
}

function makeSignal() {
  const listeners = [];
  const signal = {
    fires: 0,
    Connect(fn) {
      listeners.push(fn);
      return {
        disconnect() {
          const index = listeners.indexOf(fn);
          if (index >= 0) listeners.splice(index, 1);
        },
      };
    },
    Fire(...args) {
      signal.fires++;
      for (const fn of [...listeners]) fn(...args);
    },
  };
  return signal;
}

function okResponse(payload) {
  return { ok: true, status: 200, json: payload, text: "", headers: {} };
}

function collectText(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "text") out.push(node.content);
  if (Array.isArray(node.children)) for (const child of node.children) collectText(child, out);
  return out;
}

function findButton(node, text) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "button" && node.props && node.props.text === text) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findButton(child, text);
      if (found) return found;
    }
  }
  return null;
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Install a shared fake scheduler, create one plugin setup, and return helpers.
 */
function createHarness(options = {}) {
  let now = options.now ?? Date.parse("2026-12-23T02:30:00Z"); // Wednesday, in peak window
  const storeData = { ...(options.storeData || {}) };
  let currentModel =
    options.model === undefined
      ? { providerId: "opencode-go", modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1214" }
      : options.model;
  let session = options.session ?? null;
  let routed = options.routed ?? null;

  /** @type {any[]} */
  const requests = [];
  /** @type {any[]} */
  const toasts = [];
  /** @type {any[]} */
  const commands = {};
  /** @type {any[]} */
  const createdSignals = [];
  /** @type {any} */
  let pill = null;
  let popoverClosed = 0;
  /** @type {any[]} */
  const waiters = [];
  /** @type {number[]} */
  const waitSeconds = [];
  /** @type {any[]} */
  const unhandled = [];

  globalThis.task = {
    spawn(callback) {
      try {
        const result = callback();
        if (result && typeof result.catch === "function") result.catch((err) => unhandled.push(err));
      } catch (err) {
        unhandled.push(err);
      }
      return {};
    },
    defer(callback) {
      callback();
      return {};
    },
    delay(_seconds, callback) {
      callback();
      return {};
    },
    wait(seconds) {
      waitSeconds.push(Number(seconds));
      return new Promise((resolve) => waiters.push(resolve));
    },
    cancel() {},
  };

  const signals = {
    picker: makeSignal(),
    composerFocus: makeSignal(),
    models: makeSignal(),
    routed: makeSignal(),
    sessions: makeSignal(),
    sessionUpdated: makeSignal(),
    modelSelected: makeSignal(),
    focus: makeSignal(),
    visibility: makeSignal(),
    disposing: makeSignal(),
    locale: makeSignal(),
  };

  const services = {
    Composer: {
      Model: () => currentModel,
      PickerChanged: signals.picker,
      FocusChanged: signals.composerFocus,
    },
    Sessions: {
      Get: (id) => (session && id === session.id ? session : null),
      Routed: () => routed,
      RoutedChanged: signals.routed,
      Changed: signals.sessions,
    },
    Server: {
      OnEvent: (name) => {
        if (name === "session.updated") return signals.sessionUpdated;
        if (name === "session.model.selected") return signals.modelSelected;
        return makeSignal();
      },
    },
    Models: {
      Get: (providerId, modelId) => {
        if (currentModel && currentModel.providerId === providerId && currentModel.modelId === modelId) {
          return { modelName: currentModel.name };
        }
        return { modelName: null };
      },
      Changed: signals.models,
    },
    App: {
      VisibilityChanged: signals.visibility,
      PluginOptions: () => ({}),
    },
    Http: {
      FetchAsync(params) {
        const deferred = Promise.withResolvers();
        requests.push({ params, resolve: deferred.resolve, reject: deferred.reject });
        return deferred.promise;
      },
    },
    Store: {
      Value(name, defaultValue) {
        return {
          Get: () => (Object.prototype.hasOwnProperty.call(storeData, name) ? storeData[name] : defaultValue),
          Set: (value) => {
            storeData[name] = value;
          },
          Changed: makeSignal(),
        };
      },
    },
    I18n: {
      Date: (ms, style) => `local(${new Date(ms).toISOString()},${style})`,
      Locale: () => ({ id: "en" }),
      Changed: signals.locale,
    },
    System: {
      Now: () => now,
    },
    Toast: {
      Show(spec) {
        toasts.push(spec);
        return { Dismiss() {}, Update() {} };
      },
    },
    Popover: {
      Close() {
        popoverClosed++;
      },
    },
  };

  const ctx = {
    options: {},
    GetService: (name) => {
      if (!(name in services)) throw new Error(`unexpected service ${name}`);
      return services[name];
    },
    CreateSignal: () => {
      const signal = makeSignal();
      createdSignals.push(signal);
      return signal;
    },
    FocusChanged: signals.focus,
    Disposing: signals.disposing,
    AddComposerPill(spec) {
      pill = spec;
      return { Refresh() {} };
    },
    AddCommand(spec) {
      commands[spec.id] = spec;
      return {};
    },
  };

  setup(ctx);

  const view = {
    Handler(fn) {
      return fn;
    },
  };

  return {
    requests,
    toasts,
    commands,
    signals,
    createdSignals,
    storeData,
    waitSeconds,
    get pill() {
      return pill;
    },
    get popoverClosed() {
      return popoverClosed;
    },
    get unhandled() {
      return unhandled;
    },
    get now() {
      return now;
    },
    setNow(value) {
      now = value;
    },
    setModel(model) {
      currentModel = model;
    },
    setSession(value) {
      session = value;
    },
    setRouted(value) {
      routed = value;
    },
    show(sessionId = "s1") {
      return pill.show({ sessionId });
    },
    menu(sessionId = "s1") {
      return pill.renderMenu(view, { sessionId });
    },
    async tick(count = 1) {
      for (let i = 0; i < count; i++) {
        const pending = waiters.splice(0);
        for (const resolve of pending) resolve(1);
        await flush();
      }
    },
    async resolveRequest(response, index = 0) {
      const request = requests.splice(index, 1)[0];
      assert.ok(request, "expected a pending catalog request");
      request.resolve(response);
      await flush();
    },
    async rejectRequest(error, index = 0) {
      const request = requests.splice(index, 1)[0];
      assert.ok(request, "expected a pending catalog request");
      request.reject(error);
      await flush();
    },
    async runCommand(id = "status") {
      return commands[id].run();
    },
  };
}

// ---- tests -----------------------------------------------------------------

test("pill appears only for Go models with peak schedules and tracks the clock", async () => {
  const h = createHarness({ now: Date.parse("2026-12-23T02:30:00Z") });
  try {
    assert.equal(h.requests.length, 1, "first launch fetches the Go catalog");
    assert.equal(h.requests[0].params.url, C.GO_CATALOG_URL);
    assert.equal(h.requests[0].params.method, "GET");
    assert.equal(h.show(), null, "no guess before the catalog loads");

    await h.resolveRequest(okResponse(samplePayload));

    let view = h.show();
    assert.equal(view.label, "Peak usage ×2");
    assert.equal(view.tone, "warning");
    assert.equal(view.icon, "peak-usage:clock");
    assert.match(view.title, /DeepSeek V4\.1 Flash 1214 is currently billed at peak rates/);
    assert.match(view.title, /Peak pricing ends in 1h 30m \(Dec 23 04:00 UTC\)\./);
    assert.ok(h.storeData.catalog, "catalog is cached in the plugin store");

    // 04:00 UTC ends peak; next peak is 2h away, so the off-peak pill stays hidden.
    h.setNow(Date.parse("2026-12-23T04:00:00Z"));
    await h.tick();
    assert.equal(h.show(), null, "off-peak hidden more than 1h before the next peak");

    // Still hidden one second before the one-hour threshold.
    h.setNow(Date.parse("2026-12-23T04:59:59Z"));
    await h.tick();
    assert.equal(h.show(), null);

    // Exactly one hour before peak (05:00 UTC): the green icon-only pill appears.
    h.setNow(Date.parse("2026-12-23T05:00:00Z"));
    await h.tick();
    view = h.show();
    assert.equal(view.label, "Peak Usage Soon", "off-peak pill warns that peak starts within an hour");
    assert.equal(view.icon, "peak-usage:clock");
    assert.equal(view.tone, "success");
    assert.match(view.title, /currently billed at off-peak rates/);
    assert.match(view.title, /Peak pricing starts in 1h \(Dec 23 06:00 UTC\)\./);

    // 06:00 UTC starts the second peak window.
    h.setNow(Date.parse("2026-12-23T06:00:00Z"));
    await h.tick();
    assert.equal(h.show().label, "Peak usage ×2");

    // Flat Go model: no pill.
    h.setModel({ providerId: "opencode-go", modelId: "glm-5.3", name: "GLM-5.3" });
    h.signals.picker.Fire();
    assert.equal(h.show(), null);

    // Unknown Go model: no pill and never a guessed schedule.
    h.setModel({ providerId: "opencode-go", modelId: "mystery-1", name: "Mystery 1" });
    h.signals.picker.Fire();
    assert.equal(h.show(), null);

    // Unsupported Go schedule: no pill.
    h.setModel({ providerId: "opencode-go", modelId: "future-model", name: "Future Model" });
    h.signals.picker.Fire();
    assert.equal(h.show(), null);

    // Non-Go provider: no pill even if model id matches a Go model.
    h.setModel({ providerId: "anthropic", modelId: "deepseek-v4.1-flash", name: "DeepSeek via Anthropic" });
    h.signals.picker.Fire();
    assert.equal(h.show(), null);

    // Back to DeepSeek Go: pill returns immediately.
    h.setModel({ providerId: "opencode-go", modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1214" });
    h.signals.picker.Fire();
    assert.equal(h.show().label, "Peak usage ×2");

    // Session fallback works when the composer has no resolved model.
    h.setModel(null);
    h.setSession({ id: "s1", providerId: "opencode-go", modelId: "deepseek-v4-pro" });
    assert.equal(h.show("s1").label, "Peak usage ×2");
    assert.match(h.show("s1").title, /DeepSeek V4 Pro/);
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("cached catalog renders immediately, refreshes on expiry, and survives fetch failures", async () => {
  const start = Date.parse("2026-12-23T02:30:00Z");
  const stale = C.parseGoCatalog(samplePayload, start - 11 * 60_000);
  const h = createHarness({ now: start, storeData: { catalog: stale } });
  try {
    // Stale cache is shown at once and a background refresh is requested.
    assert.equal(h.show().label, "Peak usage ×2");
    assert.equal(h.requests.length, 1);

    await h.rejectRequest(new Error("cache offline"));
    assert.equal(h.show().label, "Peak usage unknown", "a failed refresh is not presented as a current verdict");
    assert.equal(h.show().tone, "warning");
    assert.match(h.show().title, /peak pricing is unknown because the OpenCode Go catalog could not be refreshed: cache offline\./);
    assert.match(h.show().title, /Last known cached status: peak usage ×2\./);
    const menuText = collectText(h.menu()).join("\n");
    assert.match(menuText, /Peak usage unknown/);
    assert.match(menuText, /Last known cached pricing/);
    assert.match(menuText, /Last known cached pricing\nPeak usage ×2\nNext window\nNext off-peak window · starts in 1h 30m · lasts 2h/);
    assert.match(menuText, /\(Dec 23, 04:00–06:00 UTC\)/);
    assert.match(menuText, /Off-peak: Input \$0\.15 · Cached input \$0\.003 · Output \$0\.60 per 1M tokens/);
    assert.match(menuText, /Refresh failed: cache offline/);
    assert.match(menuText, /Showing the last known catalog\./);
    assert.equal(h.requests.length, 0, "no automatic refresh until the retry window passes");

    // The slash command forces a refresh and reports the new state.
    const commandPromise = h.runCommand();
    assert.equal(h.requests.length, 1, "command refreshes despite recent failed attempt");
    const updated = {
      data: samplePayload.data.map((entry) =>
        entry.id === "deepseek-v4.1-flash"
          ? { ...entry, cost: { ...entry.cost, multipliers: [{ ...WEEKDAY_PEAK[0], factor: 3 }] } }
          : entry,
      ),
    };
    await h.resolveRequest(okResponse(updated));
    await commandPromise;
    assert.equal(h.show().label, "Peak usage ×3");
    assert.match(h.show().title, /×3 the off-peak prices/);
    const toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Peak usage ×3");
    assert.match(toast.description, /DeepSeek V4\.1 Flash 1214 is billed at peak rates \(×3 the off-peak prices\)/);
    assert.equal(h.storeData.catalog.fetchedAt, start);
    assert.equal(h.storeData.catalog.models["deepseek-v4.1-flash"].multipliers[0].factor, 3);

    // Fresh cache: no network until the 10 minute TTL expires.
    h.setNow(start + 9 * 60_000);
    await h.tick();
    assert.equal(h.requests.length, 0);
    h.setNow(start + 10 * 60_000);
    await h.tick();
    assert.equal(h.requests.length, 1, "expired cache triggers a refresh");
    await h.resolveRequest(okResponse(updated));
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("fresh cached catalog avoids the startup fetch", async () => {
  const now = Date.parse("2026-12-23T02:30:00Z");
  const cached = C.parseGoCatalog(samplePayload, now - 60_000);
  const h = createHarness({ now, storeData: { catalog: cached } });
  try {
    assert.equal(h.requests.length, 0);
    assert.equal(h.show().label, "Peak usage ×2");
    assert.equal(h.show().icon, "peak-usage:clock");
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("detail popover shows status, rates, schedule, source and a working refresh button", async () => {
  const h = createHarness({ now: Date.parse("2026-12-23T02:30:00Z") });
  try {
    await h.resolveRequest(okResponse(samplePayload));
    const tree = h.menu();
    const text = collectText(tree);
    const joined = text.join("\n");

    assert.ok(text.includes("OpenCode Go pricing"));
    assert.ok(text.includes("DeepSeek V4.1 Flash 1214 · opencode-go/deepseek-v4.1-flash"));
    assert.ok(text.includes("Peak usage ×2"));
    assert.ok(text.includes("Next window"));
    assert.ok(text.includes("Next off-peak window · starts in 1h 30m · lasts 2h"));
    assert.ok(text.some((line) => line.endsWith("(Dec 23, 04:00–06:00 UTC)")));
    assert.ok(text.some((line) => line.includes("local(2026-12-23T04:00:00.000Z,monthDayTime)") && line.includes("local(2026-12-23T06:00:00.000Z,time)") && line.endsWith("(Dec 23, 04:00–06:00 UTC)")));
    assert.ok(text.includes("Off-peak: Input $0.15 · Cached input $0.003 · Output $0.60 per 1M tokens"));
    assert.ok(text.includes("Peak ×2: Input $0.30 · Cached input $0.006 · Output $1.20 per 1M tokens"));
    assert.ok(text.includes("Peak windows: Mon–Fri 01:00–04:00 and 06:00–10:00 UTC"));
    assert.ok(text.includes("Source: OpenCode Go model catalog · checked just now"));
    assert.ok(joined.includes("Current billing"));
    assert.ok(joined.includes("Rates per 1M tokens"));

    const button = findButton(tree, "Refresh pricing");
    assert.ok(button, "refresh button exists");
    button.props.onPress();
    assert.equal(h.popoverClosed, 1);
    assert.equal(h.requests.length, 1);

    // Resolve the refresh with a changed price and make sure the popover updates.
    const repriced = {
      data: samplePayload.data.map((entry) =>
        entry.id === "deepseek-v4.1-flash"
          ? { ...entry, cost: { ...entry.cost, text: { input: { price: 0.2, cache: { read: 0.004 } }, output: { price: 0.8 } } } }
          : entry,
      ),
    };
    await h.resolveRequest(okResponse(repriced));
    const updated = collectText(h.menu()).join("\n");
    assert.match(updated, /Off-peak: Input \$0\.20 · Cached input \$0\.004 · Output \$0\.80 per 1M tokens/);
    assert.match(updated, /Peak ×2: Input \$0\.40 · Cached input \$0\.008 · Output \$1\.60 per 1M tokens/);

    // Off-peak popover wording and next window.
    h.setNow(Date.parse("2026-12-23T04:00:00Z"));
    await h.tick();
    const offpeak = collectText(h.menu());
    assert.ok(offpeak.includes("Off-peak"));
    assert.ok(offpeak.includes("Requests now use the off-peak token prices. Bring your next prompt in before peak pricing starts to avoid the higher rate."));
    assert.ok(offpeak.includes("Next peak window · starts in 2h · lasts 4h"));
    assert.ok(offpeak.some((line) => line.includes("local(2026-12-23T06:00:00.000Z,monthDayTime)") && line.includes("local(2026-12-23T10:00:00.000Z,") && line.endsWith("(Dec 23, 06:00–10:00 UTC)")));
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("slash command reports peak, off-peak, flat, non-Go, unknown and unsupported states", async () => {
  const h = createHarness({ now: Date.parse("2026-12-23T02:30:00Z") });
  try {
    await h.resolveRequest(okResponse(samplePayload));
    assert.equal(h.commands.status.slash.name, "peak-usage");

    let running = h.runCommand();
    await h.resolveRequest(okResponse(samplePayload));
    await running;
    let toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Peak usage ×2");
    assert.match(toast.description, /DeepSeek V4\.1 Flash 1214 is billed at peak rates \(×2 the off-peak prices\) on OpenCode Go\. Peak pricing ends in 1h 30m/);

    h.setNow(Date.parse("2026-12-23T04:00:00Z"));
    running = h.runCommand();
    await h.resolveRequest(okResponse(samplePayload));
    await running;
    toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Off-peak pricing");
    assert.match(toast.description, /Peak pricing starts in 2h/);

    h.setModel({ providerId: "opencode-go", modelId: "glm-5.3", name: "GLM-5.3" });
    running = h.runCommand();
    await h.resolveRequest(okResponse(samplePayload));
    await running;
    toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Flat pricing");
    assert.match(toast.description, /GLM-5\.3 has no peak\/off-peak rates/);

    h.setModel({ providerId: "openai", modelId: "gpt-6", name: "GPT-6" });
    await h.runCommand();
    assert.equal(h.requests.length, 0, "unsupported providers do not trigger a catalog fetch");
    toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "OpenCode Go & OpenRouter only");

    h.setModel({ providerId: "opencode-go", modelId: "mystery", name: "Mystery" });
    running = h.runCommand();
    await h.resolveRequest(okResponse(samplePayload));
    await running;
    toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "No Go pricing found");
    assert.match(toast.description, /opencode-go\/mystery/);

    h.setModel({ providerId: "opencode-go", modelId: "future-model", name: "Future Model" });
    running = h.runCommand();
    await h.resolveRequest(okResponse(samplePayload));
    await running;
    toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Peak schedule unavailable");
    assert.match(toast.description, /cannot evaluate/);

    h.setModel(null);
    await h.runCommand();
    assert.equal(h.requests.length, 0, "no model means no catalog fetch");
    toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "No model selected");
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("failed first fetch shows Peak usage unknown and a later refresh recovers", async () => {
  const h = createHarness({ now: Date.parse("2026-12-23T02:30:00Z") });
  try {
    await h.rejectRequest(new Error("network down"));
    let view = h.show();
    assert.equal(view.label, "Peak usage unknown");
    assert.equal(view.tone, "warning");
    assert.equal(view.icon, "peak-usage:clock");
    assert.match(view.title, /peak pricing is unknown because the OpenCode Go catalog could not be refreshed: network down\./);
    assert.equal(h.storeData.catalog, undefined);
    let menuText = collectText(h.menu()).join("\n");
    assert.match(menuText, /Peak usage unknown/);
    assert.match(menuText, /No cached pricing is available yet|A current peak or off-peak verdict is not available\./);
    assert.doesNotMatch(menuText, /Last known cached pricing/);

    // Retry is held back for one minute after a failure.
    await h.tick();
    assert.equal(h.requests.length, 0);
    assert.equal(h.show().label, "Peak usage unknown");

    // Command forces a retry immediately and reports the same failure.
    const running = h.runCommand();
    assert.equal(h.requests.length, 1);
    await h.rejectRequest(new Error("HTTP 503"));
    await running;
    let toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Peak usage unknown");
    assert.equal(toast.variant, "error");
    assert.match(toast.description, /HTTP 503/);
    assert.equal(h.show().label, "Peak usage unknown");

    // A successful command refresh recovers to a real verdict.
    const recovered = h.runCommand();
    await h.resolveRequest(okResponse(samplePayload));
    await recovered;
    toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Peak usage ×2");
    view = h.show();
    assert.equal(view.label, "Peak usage ×2");
    assert.doesNotMatch(view.title, /unknown|refresh failed/);

    // Retry after failure is allowed once 60 seconds have passed.
    const retryHarness = createHarness({ now: Date.parse("2026-12-23T02:30:00Z") });
    try {
      await retryHarness.rejectRequest(new Error("temporary"));
      assert.equal(retryHarness.show().label, "Peak usage unknown");
      await retryHarness.tick();
      assert.equal(retryHarness.requests.length, 0);
      retryHarness.setNow(retryHarness.now + 60_000);
      await retryHarness.tick();
      assert.equal(retryHarness.requests.length, 1);
      // While retrying, the last failure is still indicated.
      assert.equal(retryHarness.show().label, "Peak usage unknown");
      await retryHarness.resolveRequest(okResponse(samplePayload));
      assert.equal(retryHarness.show().label, "Peak usage ×2");
    } finally {
      retryHarness.signals.disposing.Fire("disable");
    }
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("a slow timer gap (sleep/wake) refreshes an expired cache", async () => {
  const start = Date.parse("2026-12-23T02:30:00Z");
  const cached = C.parseGoCatalog(samplePayload, start);
  const h = createHarness({ now: start, storeData: { catalog: cached } });
  try {
    assert.equal(h.requests.length, 0);
    // Simulate the machine sleeping for 30 minutes: jump the clock and tick once.
    h.setNow(start + 30 * 60_000);
    await h.tick();
    assert.equal(h.requests.length, 1);
    await h.resolveRequest(okResponse(samplePayload));
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("OpenRouter all-timed endpoints give definitive peak and lead-hour labels", async () => {
  const minimaxId = "minimax/minimax-m3.1-flash";
  const h = createHarness({
    now: Date.parse("2026-12-23T05:00:00Z"), // Wednesday, inside MiniMax's 01:00–15:00 UTC peak
    model: { providerId: "openrouter", modelId: minimaxId, name: "MiniMax M3.1 Flash" },
  });
  try {
    assert.equal(h.requests.length, 1, "selected OpenRouter model fetches its endpoints");
    assert.equal(h.requests[0].params.url, C.openRouterEndpointsUrl(minimaxId));
    assert.equal(h.requests[0].params.method, "GET");
    assert.equal(h.show(), null, "no guess before the endpoint catalog loads");

    await h.resolveRequest(okResponse(minimaxAllTimedPayload));
    assert.equal(h.storeData.catalog, undefined, "Go catalog is not fetched for an OpenRouter-only selection");
    assert.ok(h.storeData.openrouterEndpoints, "OpenRouter endpoint catalog is cached in its own store");
    assert.deepEqual(Object.keys(h.storeData.openrouterEndpoints.models), [minimaxId]);

    let view = h.show();
    assert.equal(view.label, "Peak usage ×2");
    assert.equal(view.tone, "warning");
    assert.match(view.title, /MiniMax M3\.1 Flash: Peak usage ×2 on OpenRouter\./);
    assert.match(view.title, /All 2 listed endpoints are currently in peak windows \(×2 the off-peak rates\)\./);
    assert.match(view.title, /Next off-peak window starts in 10h \(Dec 23 15:00 UTC\)\./);

    let menuText = collectText(h.menu()).join("\n");
    assert.match(menuText, /OpenRouter pricing/);
    assert.match(menuText, /MiniMax M3\.1 Flash · openrouter\/minimax\/minimax-m3\.1-flash/);
    assert.match(menuText, /All 2 listed endpoints are currently in peak windows/);
    assert.match(menuText, /Next off-peak window · starts in 10h · lasts 10h/);
    assert.match(menuText, /\(Dec 23, 15:00 – Dec 24, 01:00 UTC\)/);
    assert.match(menuText, /Timed endpoints/);
    assert.match(menuText, /Minimax — Peak ×2 now/);
    assert.match(menuText, /Now: Input \$0\.15 · Cached input \$0\.015 · Output \$0\.60 per 1M tokens/);
    assert.match(menuText, /Peak windows: Daily 01:00–15:00 UTC/);
    assert.match(menuText, /Minimax Backup · minimax-backup — Peak ×2 now/);
    assert.match(menuText, /OpenRouter routing decides which listed endpoint bills each request/);
    assert.match(menuText, /Source: OpenRouter endpoint catalog · checked just now/);
    assert.doesNotMatch(menuText, /Flat endpoints/);

    // 15:00 UTC ends the daily peak window; next peak is 10h away, so the pill hides.
    h.setNow(Date.parse("2026-12-23T15:00:00Z"));
    await h.tick(); // stale TTL: refresh
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].params.url, C.openRouterEndpointsUrl(minimaxId));
    await h.resolveRequest(okResponse(minimaxAllTimedPayload));
    assert.equal(h.show(), null, "off-peak hidden more than 1h before the next peak");
    menuText = collectText(h.menu()).join("\n");
    assert.match(menuText, /Off-peak/);
    assert.match(menuText, /Next peak window · starts in 10h · lasts 14h/);
    assert.match(menuText, /\(Dec 24, 01:00–15:00 UTC\)/);

    // 00:30 UTC next day: all endpoints enter peak at 01:00, within the one-hour lead.
    h.setNow(Date.parse("2026-12-24T00:30:00Z"));
    await h.tick(); // stale TTL: refresh
    assert.equal(h.requests.length, 1);
    await h.resolveRequest(okResponse(minimaxAllTimedPayload));
    view = h.show();
    assert.equal(view.label, "Peak Usage Soon");
    assert.equal(view.tone, "success");
    assert.match(view.title, /No listed endpoint is in peak now; all 2 timed endpoints enter peak at the same time within the next hour\./);
    assert.match(view.title, /Next peak window starts in 30m \(Dec 24 01:00 UTC\)\./);
    menuText = collectText(h.menu()).join("\n");
    assert.match(menuText, /Next peak window · starts in 30m · lasts 14h/);
    assert.match(menuText, /\(Dec 24, 01:00–15:00 UTC\)/);

    h.setNow(Date.parse("2026-12-24T01:00:00Z"));
    await h.tick(); // 30m after the 00:30 refresh, past the 10m TTL: refresh once
    assert.equal(h.requests.length, 1);
    await h.resolveRequest(okResponse(minimaxAllTimedPayload));
    view = h.show();
    assert.equal(view.label, "Peak usage ×2");

    // A flat OpenRouter model is hidden and reports Flat pricing.
    h.setModel({ providerId: "openrouter", modelId: "openai/gpt-6", name: "GPT-6" });
    h.signals.picker.Fire();
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].params.url, C.openRouterEndpointsUrl("openai/gpt-6"));
    await h.resolveRequest(okResponse(gptFlatPayload));
    assert.equal(h.show(), null);
    const running = h.runCommand();
    assert.equal(h.requests.length, 1);
    await h.resolveRequest(okResponse(gptFlatPayload));
    await running;
    let toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Flat pricing");
    assert.match(toast.description, /GPT-6 has no time-based peak\/off-peak pricing across its listed OpenRouter endpoints\./);

    // Switching to Go fetches the Go catalog lazily and independently.
    h.setModel({ providerId: "opencode-go", modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1214" });
    h.signals.picker.Fire();
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].params.url, C.GO_CATALOG_URL);
    assert.equal(h.show(), null, "Go pill waits for the Go catalog");
    await h.resolveRequest(okResponse(samplePayload));
    assert.equal(h.show().label, "Peak usage ×2");
    assert.ok(h.storeData.catalog);
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("OpenRouter mixed endpoints use possible labels and show the endpoint breakdown", async () => {
  const minimaxId = "minimax/minimax-m3.1-flash";
  const h = createHarness({
    now: Date.parse("2026-12-23T05:00:00Z"),
    model: { providerId: "openrouter", modelId: minimaxId, name: "MiniMax M3.1 Flash" },
  });
  try {
    await h.resolveRequest(okResponse(minimaxMixedPayload));
    let view = h.show();
    assert.equal(view.label, "Peak usage possible");
    assert.equal(view.tone, "warning");
    assert.match(view.title, /Peak usage possible on OpenRouter\./);
    assert.match(view.title, /1 of 3 listed endpoints are in peak windows; the rest are off-peak or flat\. Actual billing depends on OpenRouter routing\./);
    assert.match(view.title, /Next all-off-peak window starts in 10h \(Dec 23 15:00 UTC\)\./);

    let menuText = collectText(h.menu()).join("\n");
    assert.match(menuText, /Current billing\nPeak usage possible/);
    assert.match(menuText, /Next all-off-peak window · starts in 10h · lasts 10h/);
    assert.match(menuText, /\(Dec 23, 15:00 – Dec 24, 01:00 UTC\)/);
    assert.match(menuText, /Timed endpoints/);
    assert.match(menuText, /Minimax — Peak ×2 now/);
    assert.match(menuText, /Flat endpoints \(2\): ModelRun, Venice/);
    assert.match(menuText, /Now: Input \$0\.15 · Cached input \$0\.015 · Output \$0\.60 per 1M tokens/);
    assert.match(menuText, /Peak windows: Daily 01:00–15:00 UTC/);

    // 00:30 UTC next day: one timed endpoint enters peak within the hour; flat endpoints remain flat.
    h.setNow(Date.parse("2026-12-24T00:30:00Z"));
    await h.tick(); // stale TTL: refresh
    assert.equal(h.requests.length, 1);
    await h.resolveRequest(okResponse(minimaxMixedPayload));
    view = h.show();
    assert.equal(view.label, "Peak usage possible soon");
    assert.equal(view.tone, "warning");
    assert.match(view.title, /No listed endpoint is in peak now, but at least one enters a peak window within the next hour while other endpoints are off-peak or flat\./);
    assert.match(view.title, /Next possible peak window starts in 30m \(Dec 24 01:00 UTC\)\./);
    menuText = collectText(h.menu()).join("\n");
    assert.match(menuText, /Next possible peak window · starts in 30m · lasts 14h/);
    assert.match(menuText, /\(Dec 24, 01:00–15:00 UTC\)/);

    h.setNow(Date.parse("2026-12-24T01:00:00Z"));
    await h.tick(); // stale TTL: refresh once
    assert.equal(h.requests.length, 1);
    await h.resolveRequest(okResponse(minimaxMixedPayload));
    view = h.show();
    assert.equal(view.label, "Peak usage possible");
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("OpenRouter refresh failure shows Peak usage unknown with cached endpoint details, then recovers", async () => {
  const start = Date.parse("2026-12-23T05:00:00Z");
  const minimaxId = "minimax/minimax-m3.1-flash";
  const h = createHarness({
    now: start,
    storeData: {
      openrouterEndpoints: endpointCacheFor(minimaxAllTimedPayload, minimaxId, start - 11 * 60_000),
    },
    model: { providerId: "openrouter", modelId: minimaxId, name: "MiniMax M3.1 Flash" },
  });
  try {
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].params.url, C.openRouterEndpointsUrl(minimaxId));
    assert.equal(h.show().label, "Peak usage ×2", "stale cache is shown while its refresh is in flight");

    await h.rejectRequest(new Error("OR down"));
    const view = h.show();
    assert.equal(view.label, "Peak usage unknown");
    assert.equal(view.tone, "warning");
    assert.match(view.title, /peak pricing is unknown because the OpenRouter catalog could not be refreshed: OR down\./);
    assert.match(view.title, /Last known cached status: Peak usage ×2\./);

    const menuText = collectText(h.menu()).join("\n");
    assert.match(menuText, /OpenRouter pricing/);
    assert.match(menuText, /Peak usage unknown/);
    assert.match(menuText, /Last known cached pricing/);
    assert.match(menuText, /Peak usage ×2/);
    assert.match(menuText, /Next off-peak window · starts in 10h · lasts 10h/);
    assert.match(menuText, /\(Dec 23, 15:00 – Dec 24, 01:00 UTC\)/);
    assert.match(menuText, /Timed endpoints/);
    assert.match(menuText, /Minimax — Peak ×2 now/);
    assert.match(menuText, /Refresh failed: OR down/);

    // Automatic retry starts after 60 seconds, but the pill stays unknown until it succeeds.
    h.setNow(start + 60_000);
    await h.tick();
    assert.equal(h.requests.length, 1);
    assert.equal(h.show().label, "Peak usage unknown");
    await h.rejectRequest(new Error("OR still down"));
    assert.equal(h.show().label, "Peak usage unknown");

    // The slash command forces a refresh; success restores the endpoint-aware verdict.
    const running = h.runCommand();
    assert.equal(h.requests.length, 1);
    await h.resolveRequest(okResponse(minimaxAllTimedPayload));
    await running;
    assert.equal(h.show().label, "Peak usage ×2");
    assert.doesNotMatch(h.show().title, /unknown|refresh failed/);
    const toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Peak usage ×2");
    assert.match(
      toast.description,
      /MiniMax M3\.1 Flash on OpenRouter: All 2 listed endpoints are currently in peak windows \(×2 the off-peak rates\)\. Next off-peak window starts in 9h 59m and lasts 10h/,
    );
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("failed OpenRouter endpoint fetch shows unknown, then treats an empty endpoint list as flat", async () => {
  const h = createHarness({
    now: Date.parse("2026-12-23T05:00:00Z"),
    model: { providerId: "openrouter", modelId: "some/future-model", name: "Future Model" },
  });
  try {
    await h.rejectRequest(new Error("offline"));
    assert.equal(h.show().label, "Peak usage unknown");
    assert.match(h.show().title, /OpenRouter catalog could not be refreshed: offline/);
    const running = h.runCommand();
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].params.url, C.openRouterEndpointsUrl("some/future-model"));
    await h.resolveRequest(okResponse(futureFlatPayload));
    await running;
    assert.equal(h.show(), null, "once known, a model with no endpoints hides again");
    const toast = h.toasts[h.toasts.length - 1];
    assert.equal(toast.title, "Flat pricing");
    assert.match(toast.description, /Future Model has no time-based peak\/off-peak pricing across its listed OpenRouter endpoints\./);
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("openrouter-authored models keep their author/slug id; provider-prefixed ids are stripped", async () => {
  const autoPayload = {
    data: { id: "openrouter/auto", name: "Auto Router", endpoints: [] },
  };
  const h = createHarness({
    now: Date.parse("2026-12-23T05:00:00Z"),
    model: { providerId: "openrouter", modelId: "openrouter/auto", name: "Auto Router" },
  });
  try {
    // "openrouter" is the endpoint author here, not a provider prefix: the
    // fetch must hit /models/openrouter/auto/endpoints, not /models/auto/.
    assert.equal(h.requests.length, 1, "startup fetches the endpoint list");
    assert.equal(h.requests[0].params.url, C.openRouterEndpointsUrl("openrouter/auto"));
    await h.resolveRequest(okResponse(autoPayload));
    assert.equal(h.show(), null, "an empty endpoint list is flat and hidden");
    assert.ok(h.storeData.openrouterEndpoints.models["openrouter/auto"], "cache key keeps the full author/slug id");

    // A provider-prefixed model id still resolves to the plain OpenRouter id.
    h.setModel({ providerId: "openrouter", modelId: "openrouter/openai/gpt-6", name: "GPT-6" });
    h.signals.picker.Fire();
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].params.url, C.openRouterEndpointsUrl("openai/gpt-6"));
    await h.resolveRequest(okResponse(gptFlatPayload));
    assert.equal(h.show(), null);
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("clock checks wait for the next minute boundary and model switches stay immediate", async () => {
  const start = Date.parse("2026-12-23T02:30:15.250Z");
  const h = createHarness({ now: start });
  try {
    assert.equal(h.waitSeconds.length, 1);
    assert.ok(
      Math.abs(h.waitSeconds[0] - 44.77) < 0.005,
      `expected first wait ≈ 44.77s to 02:31:00.02, got ${h.waitSeconds[0]}`,
    );
    await h.resolveRequest(okResponse(samplePayload));
    assert.equal(h.show().label, "Peak usage ×2");

    // Model switches update immediately, without waiting for or resetting the minute timer.
    h.setModel({ providerId: "opencode-go", modelId: "glm-5.3", name: "GLM-5.3" });
    h.signals.picker.Fire();
    assert.equal(h.show(), null);
    h.setModel({ providerId: "opencode-go", modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1214" });
    h.signals.picker.Fire();
    assert.equal(h.show().label, "Peak usage ×2");
    assert.equal(h.waitSeconds.length, 1, "model switches do not schedule extra timer wakeups");

    // A premature wake re-waits for the remaining time instead of polling.
    h.setNow(start + 5_000); // 02:30:20.250
    await h.tick();
    assert.equal(h.waitSeconds.length, 2);
    assert.ok(
      Math.abs(h.waitSeconds[1] - 39.77) < 0.005,
      `expected re-wait ≈ 39.77s to 02:31:00.02, got ${h.waitSeconds[1]}`,
    );
    assert.equal(h.show().label, "Peak usage ×2");

    // At the next boundary the check runs once and schedules the following :00.
    h.setNow(Date.parse("2026-12-23T02:31:00.000Z"));
    await h.tick();
    assert.equal(h.waitSeconds.length, 3);
    assert.ok(
      Math.abs(h.waitSeconds[2] - 60.02) < 0.005,
      `expected next wait ≈ 60.02s to 02:32:00.02, got ${h.waitSeconds[2]}`,
    );
    assert.equal(h.requests.length, 0, "fresh catalog is not refetched on the minute tick");
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("an ongoing off-peak session flips to Peak usage at the minute boundary", async () => {
  const h = createHarness({ now: Date.parse("2026-12-23T00:59:45Z") });
  try {
    assert.equal(h.waitSeconds.length, 1);
    assert.ok(Math.abs(h.waitSeconds[0] - 15.02) < 0.005, "first wait lands just after 01:00:00");
    await h.resolveRequest(okResponse(samplePayload));

    let view = h.show();
    assert.equal(view.label, "Peak Usage Soon", "off-peak pill warns that peak starts within an hour");
    assert.equal(view.icon, "peak-usage:clock");
    assert.equal(view.tone, "success");
    assert.match(view.title, /currently billed at off-peak rates/);
    assert.match(view.title, /Peak pricing starts in 15s \(Dec 23 01:00 UTC\)\./);

    // No model switch or new session: the wall clock crosses into peak hours.
    h.setNow(Date.parse("2026-12-23T01:00:00.000Z"));
    await h.tick();
    view = h.show();
    assert.equal(view.label, "Peak usage ×2");
    assert.equal(view.tone, "warning");
    assert.match(view.title, /currently billed at peak rates/);
    assert.match(view.title, /Peak pricing ends in 3h \(Dec 23 04:00 UTC\)\./);
    assert.equal(h.requests.length, 0, "boundary check uses the cached catalog");
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});

test("off-peak pill appears exactly at the one-hour threshold without polling while hidden", async () => {
  const start = Date.parse("2026-12-23T04:58:30Z"); // off-peak, next peak at 06:00 UTC
  const cached = C.parseGoCatalog(samplePayload, start);
  const h = createHarness({ now: start, storeData: { catalog: cached } });
  try {
    const changed = h.createdSignals[0];
    assert.equal(h.requests.length, 0);
    assert.equal(h.show(), null, "hidden 1h 1m 30s before peak");
    let fires = changed.fires;

    // At 04:59:00 the timer re-evaluates, but the pill is still hidden and remains unchanged.
    h.setNow(Date.parse("2026-12-23T04:59:00Z"));
    await h.tick();
    assert.equal(h.show(), null);
    assert.equal(changed.fires, fires, "no UI invalidation while the hidden state is unchanged");

    // A premature wake just before 05:00 only re-waits; still hidden, still no invalidation.
    h.setNow(Date.parse("2026-12-23T04:59:59Z"));
    await h.tick();
    assert.equal(h.show(), null);
    assert.equal(changed.fires, fires);

    // 05:00:00 is exactly one hour before the 06:00 peak: the pill becomes visible.
    h.setNow(Date.parse("2026-12-23T05:00:00Z"));
    await h.tick();
    assert.equal(changed.fires, fires + 1, "threshold crossing invalidates the composer pill");
    let view = h.show();
    assert.equal(view.label, "Peak Usage Soon");
    assert.equal(view.tone, "success");
    assert.match(view.title, /Peak pricing starts in 1h \(Dec 23 06:00 UTC\)\./);

    // One minute later the pill is already visible; no redundant invalidation.
    fires = changed.fires;
    h.setNow(Date.parse("2026-12-23T05:01:00Z"));
    await h.tick();
    view = h.show();
    assert.equal(view.label, "Peak Usage Soon");
    assert.equal(changed.fires, fires);
    assert.equal(h.requests.length, 0, "fresh catalog is not refetched by the threshold checks");
    assert.equal(h.unhandled.length, 0);
  } finally {
    h.signals.disposing.Fire("disable");
  }
});
