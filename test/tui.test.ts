// Run with: bun --conditions=browser run test/tui.test.ts
// Exercises the real Solid/TUI entry with mocked JSX runtime, host context,
// storage, clocks, and fetch.
import { mock } from "bun:test";
import { For, Show, createSignal } from "solid-js";

type ModelRef = { providerID: string; modelID: string; variant?: string };

function renderNode(node: any): any {
  if (node == null || typeof node === "boolean") return null;
  if (typeof node === "string" || typeof node === "number") return node;
  if (Array.isArray(node)) return node.map(renderNode).filter((item) => item != null);
  if (typeof node === "function") return renderNode(node());
  if (typeof node !== "object") return node;
  return node;
}

function jsx(tag: any, props: any = {}) {
  if (tag === For) {
    const items = Array.isArray(props.each) ? props.each : [];
    return items.map((item: any) => jsx(FragmentTag, { children: props.children(item) }));
  }
  if (tag === Show) {
    if (!props.when) return null;
    if (typeof props.children === "function") return props.children(() => props.when);
    return props.children ?? null;
  }
  if (tag === FragmentTag) return props.children;
  if (typeof tag === "function") return tag(props);
  const children = props.children;
  return { tag, ...props, children };
}

const FragmentTag = Symbol("Fragment");
mock.module("@opentui/solid/jsx-runtime", () => ({
  jsx,
  jsxs: jsx,
  jsxDEV: jsx,
  Fragment: FragmentTag,
}));

const { default: tui } = await import("../tui/index.tsx");

const C = require("../gui/shared/catalog.js") as typeof import("../gui/shared/catalog.js");

const realNow = Date.now;
let now = Date.parse("2026-12-23T02:30:00Z"); // Wednesday, inside 01:00–04:00 UTC peak
Date.now = () => now;

let failed = 0;
function check(name: string, condition: boolean, extra?: unknown) {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${condition ? "" : ` :: ${JSON.stringify(extra)}`}`);
  if (!condition) failed++;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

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

const goPayload = {
  data: [
    {
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash 1214",
      cost: {
        text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } },
        multipliers: WEEKDAY_PEAK,
      },
    },
    {
      id: "glm-5.3",
      name: "GLM-5.3",
      cost: { text: { input: { price: 1.4, cache: { read: 0.26 } }, output: { price: 4.4 } } },
    },
  ],
};

const mixedOpenRouterPayload = {
  data: {
    id: "minimax/minimax-m3.1-flash",
    name: "MiniMax: MiniMax M3.1 Flash",
    endpoints: [
      {
        provider_name: "Minimax",
        tag: "minimax",
        pricing: {
          prompt: "0.00000015",
          completion: "0.0000006",
          input_cache_read: "0.000000015",
          overrides: [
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
          ],
        },
      },
      {
        provider_name: "Venice",
        tag: "venice",
        pricing: { prompt: "0.0000000975", completion: "0.00000039", input_cache_read: "0.00000000975" },
      },
    ],
  },
};

type PendingRequest = {
  url: string;
  respond: (payload: unknown) => void;
  fail: (message: string) => void;
};

function createHarness(options: { saved?: Record<string, unknown>; model?: ModelRef } = {}) {
  now = Date.parse("2026-12-23T02:30:00Z");
  Date.now = () => now;
  const requests: PendingRequest[] = [];
  const toasts: any[] = [];
  const commands: any[] = [];
  const modalCalls: { show: number; clear: number; size?: string; centered?: boolean } = {
    show: 0,
    clear: 0,
  };
  let slotArgs: any;
  let unregisterSlots = 0;
  let renderDialog: (() => unknown) | undefined;
  const storeState: Record<string, { saved: unknown }> = {
    catalog: { saved: options.saved?.catalog ?? null },
    openrouterEndpoints: { saved: options.saved?.openrouterEndpoints ?? null },
  };
  const [model, setModel] = createSignal<ModelRef | undefined>(
    options.model ?? { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
  );

  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    const deferred = Promise.withResolvers<string>();
    requests.push({
      url,
      respond: (payload) => deferred.resolve(JSON.stringify(payload)),
      fail: (message) => deferred.reject(new Error(message)),
    });
    const text = await deferred.promise;
    return { ok: true, status: 200, text: async () => text };
  }) as any;

  const context: any = {
    ui: {
      model: { current: () => model() },
      slot: (args: any) => {
        slotArgs = args;
        return () => {
          unregisterSlots++;
        };
      },
      toast: {
        show: (spec: any) => {
          toasts.push(spec);
        },
      },
      dialog: {
        show: (factory: () => unknown) => {
          renderDialog = factory;
          modalCalls.show++;
        },
        set: (opts: any) => {
          modalCalls.size = opts.size;
          modalCalls.centered = opts.centered;
        },
        clear: () => {
          modalCalls.clear++;
        },
      },
    },
    keymap: {
      layer: (factory: () => any) => {
        const layer = factory();
        commands.splice(0, commands.length, ...(layer?.commands ?? []));
      },
    },
    storage: {
      store: (name: string, _options: any) => {
        if (!storeState[name]) storeState[name] = { saved: null };
        const state = storeState[name];
        const store = {
          get saved() {
            return state.saved;
          },
        };
        const update = (mutation: (draft: { saved: unknown }) => void) => {
          mutation(state);
          return Promise.resolve();
        };
        return [store, update];
      },
    },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#808080",
        feedback: {
          success: { base: "#6bd586" },
          error: { base: "#f17471" },
          warning: { base: "#f2cf76" },
          info: { base: "#a2bcff" },
        },
      },
    },
    location: undefined,
    data: {
      location: {
        model: {
          list: () => [
            { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1214" },
            { providerID: "openrouter", modelID: "minimax/minimax-m3.1-flash", name: "MiniMax M3.1 Flash" },
          ],
          sync: () => Promise.resolve(),
        },
      },
    },
  };

  const dispose = tui.setup(context) as (() => void) | void;

  function renderPill(mode = "normal") {
    if (!slotArgs) return null;
    return renderNode(slotArgs.render({ mode, showDetails: true }));
  }

  function texts(node: any): string[] {
    const out: string[] = [];
    const visit = (value: any) => {
      if (value == null || typeof value === "boolean") return;
      if (typeof value === "string" || typeof value === "number") {
        out.push(String(value));
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (typeof value === "object") {
        if (value.fg !== undefined && value.children !== undefined) {
          const before = out.length;
          visit(value.children);
          if (out.length === before && value.children != null) out.push(String(value.children));
          return;
        }
        if ("children" in value) visit(value.children);
      }
    };
    visit(node);
    return out;
  }

  function dialogTexts() {
    return renderDialog ? texts(renderNode(renderDialog())) : [];
  }

  function dialogNode() {
    return renderDialog ? renderNode(renderDialog()) : null;
  }

  function findClickable(node: any, labelPart: string): any {
    if (!node) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findClickable(item, labelPart);
        if (found) return found;
      }
      return null;
    }
    if (typeof node !== "object") return null;
    if (typeof node.onMouseUp === "function" && texts(node).some((line) => line.includes(labelPart))) {
      return node;
    }
    if ("children" in node) {
      const found = findClickable(node.children, labelPart);
      if (found) return found;
    }
    return null;
  }

  return {
    requests,
    toasts,
    commands,
    modalCalls,
    storeState,
    get slotArgs() {
      return slotArgs;
    },
    get dispose() {
      return dispose;
    },
    get unregisterSlots() {
      return unregisterSlots;
    },
    setModel,
    renderPill,
    dialogTexts,
    dialogNode,
    findClickable,
    async respond(payload: unknown, index = 0) {
      const request = requests.splice(index, 1)[0];
      if (!request) throw new Error("expected a pending request");
      request.respond(payload);
      await tick();
      await tick();
    },
    async reject(message: string, index = 0) {
      const request = requests.splice(index, 1)[0];
      if (!request) throw new Error("expected a pending request");
      request.fail(message);
      await tick();
      await tick();
    },
    restore() {
      globalThis.fetch = previousFetch;
      Date.now = realNow;
    },
  };
}

function pillFor(h: ReturnType<typeof createHarness>, mode = "normal") {
  const node = h.renderPill(mode);
  if (!node || typeof node !== "object") return null;
  const children = Array.isArray(node.children) ? node.children : [node.children];
  const dot = children.find((c: any) => c && typeof c === "object" && c.children === "●");
  const label = children
    .filter((c: any) => c && typeof c === "object" && typeof c.children === "string")
    .at(-1);
  return {
    node,
    dotColor: dot?.fg,
    label: label?.children,
  };
}

// ---- 1. Startup, pill, details, refresh command, failure/recovery --------
{
  const h = createHarness();
  check("registers prompt.footer.status slot", h.slotArgs?.append === "prompt.footer.status");
  check(
    "registers /peak-usage and details palette commands",
    h.commands.some((c) => c.slash?.name === "peak-usage" && c.palette === true) &&
      h.commands.some((c) => c.id === "peak-usage.details" && c.palette === true),
    h.commands.map((c) => ({ id: c.id, slash: c.slash })),
  );
  check(
    "startup fetches the Go catalog",
    h.requests.length === 1 && h.requests[0].url === C.GO_CATALOG_URL,
    h.requests.map((r) => r.url),
  );

  check("pill hidden before first catalog response", h.renderPill() === null);

  await h.respond(goPayload);
  const peak = pillFor(h);
  check(
    "peak pill renders warning dot and label",
    peak?.label === "Peak usage ×2" && peak?.dotColor === "#f2cf76",
    peak,
  );
  check(
    "catalog persisted to TUI storage",
    (h.storeState.catalog.saved as any)?.models?.["deepseek-v4.1-flash"]?.name === "DeepSeek V4.1 Flash 1214",
    h.storeState.catalog,
  );

  // Clicking the pill opens the reactive detail dialog.
  peak!.node.onMouseUp({ button: 0 });
  check("pill click opens details dialog", h.modalCalls.show === 1 && h.modalCalls.size === "large");
  const details = h.dialogTexts();
  check(
    "details include billing, rates, schedule and source",
    details.includes("OpenCode Go pricing") &&
      details.includes("Peak usage ×2") &&
      details.some((line) => line.includes("Rates per 1M tokens")) &&
      details.some((line) => line.includes("Peak windows")) &&
      details.some((line) => line.includes("Source: OpenCode Go model catalog")) &&
      details.some((line) => line.includes("/peak-usage")),
    details,
  );

  // Refresh button inside dialog triggers a catalog fetch without closing it.
  const refreshButton = h.findClickable(h.dialogNode(), "Refresh pricing");
  check("dialog exposes a Refresh pricing control", !!refreshButton);
  refreshButton?.onMouseUp({ button: 0 });
  await tick();
  check(
    "dialog refresh fetches catalog and keeps dialog open",
    h.requests.length === 1 && h.requests[0].url === C.GO_CATALOG_URL && h.modalCalls.clear === 0,
    { requests: h.requests.map((r) => r.url), clear: h.modalCalls.clear },
  );
  await h.respond(goPayload);
  const closeButton = h.findClickable(h.dialogNode(), "Close");
  check("dialog exposes a Close control", !!closeButton);
  closeButton?.onMouseUp({ button: 0 });
  check("dialog Close clears the dialog", h.modalCalls.clear === 1);

  // Slash command refreshes the active catalog and reports via toast.
  const statusCommand = h.commands.find((c) => c.slash?.name === "peak-usage");
  const commandPromise = statusCommand.run();
  await tick();
  check("command fetches active provider catalog", h.requests.length === 1 && h.requests[0].url === C.GO_CATALOG_URL);
  await h.respond(goPayload);
  await commandPromise;
  check(
    "command shows peak toast",
    h.toasts.length === 1 &&
      h.toasts[0].title === "Peak usage ×2" &&
      h.toasts[0].variant === "warning" &&
      /DeepSeek V4\.1 Flash 1214 is billed at peak rates/.test(h.toasts[0].message),
    h.toasts,
  );

  // Failure keeps the pill unknown and shows cached details in the dialog.
  const failPromise = statusCommand.run();
  await tick();
  await h.reject("network down");
  await failPromise;
  const unknown = pillFor(h);
  check("failed refresh shows Peak usage unknown warning", unknown?.label === "Peak usage unknown" && unknown?.dotColor === "#f2cf76", unknown);
  check(
    "failure toast is error with reason",
    h.toasts.at(-1)?.title === "Peak usage unknown" &&
      h.toasts.at(-1)?.variant === "error" &&
      /network down/.test(h.toasts.at(-1)?.message),
    h.toasts.at(-1),
  );
  h.renderPill();
  const cachedDetails = h.dialogTexts();
  check(
    "unknown dialog shows last known cached pricing",
    cachedDetails.some((line) => line.includes("Last known cached pricing")) &&
      cachedDetails.some((line) => line.includes("Peak usage ×2")) &&
      cachedDetails.some((line) => line.includes("Refresh failed: network down")) &&
      cachedDetails.some((line) => line.includes("Refreshing pricing") === false),
    cachedDetails,
  );

  // Recovery after retry succeeds.
  const recoverPromise = statusCommand.run();
  await tick();
  await h.respond(goPayload);
  await recoverPromise;
  check("recovered pill shows peak again", pillFor(h)?.label === "Peak usage ×2");

  // Off-peak far away hides the pill; final hour shows green "Peak Usage Soon".
  const offpeakCommand = h.commands.find((c) => c.slash?.name === "peak-usage");
  now = Date.parse("2026-12-23T04:30:00Z"); // off-peak, next peak 06:00 (1.5h away)
  const offpeakPromise = offpeakCommand.run();
  await tick();
  await h.respond(goPayload);
  await offpeakPromise;
  check("off-peak beyond one hour stays hidden", pillFor(h) === null);

  now = Date.parse("2026-12-23T05:30:00Z"); // within 60 minutes of 06:00 UTC peak
  const soonPromise = offpeakCommand.run();
  await tick();
  await h.respond(goPayload);
  await soonPromise;
  const soon = pillFor(h);
  check("final hour shows green Peak Usage Soon", soon?.label === "Peak Usage Soon" && soon?.dotColor === "#6bd586", soon);

  // Model switch to OpenRouter fetches its endpoint list and labels mixed sets.
  h.setModel({ providerID: "openrouter", modelID: "minimax/minimax-m3.1-flash" });
  await tick();
  await tick();
  check(
    "OpenRouter model switch fetches endpoints URL",
    h.requests.length === 1 && h.requests[0].url === "https://openrouter.ai/api/v1/models/minimax/minimax-m3.1-flash/endpoints",
    h.requests.map((r) => r.url),
  );
  check("pill hidden until OpenRouter endpoint data loads", pillFor(h) === null);
  await h.respond(mixedOpenRouterPayload);
  const mixed = pillFor(h);
  check("mixed OpenRouter endpoints show Peak usage possible", mixed?.label === "Peak usage possible" && mixed?.dotColor === "#f2cf76", mixed);
  check(
    "OpenRouter endpoint cache persisted",
    !!(h.storeState.openrouterEndpoints.saved as any)?.models?.["minimax/minimax-m3.1-flash"],
    h.storeState.openrouterEndpoints,
  );
  h.renderPill();
  const orDetails = h.dialogTexts();
  check(
    "OpenRouter details include endpoint breakdown",
    orDetails.includes("Timed endpoints") &&
      orDetails.some((line) => line.includes("Minimax") && line.includes("Peak ×2 now")) &&
      orDetails.some((line) => line.includes("Flat endpoints (1): Venice")) &&
      orDetails.some((line) => line.includes("OpenRouter routing decides")),
    orDetails,
  );

  // Cleanup unregisters the slot and stops side effects.
  const beforeDisposeRequests = h.requests.length;
  (h.dispose as () => void)();
  check("cleanup unregisters the slot", h.unregisterSlots === 1);
  h.setModel({ providerID: "opencode-go", modelID: "glm-5.3" });
  await tick();
  await tick();
  check("no fetches after cleanup", h.requests.length === beforeDisposeRequests, h.requests);
  h.restore();
}

// ---- 2. Cached catalog renders immediately without startup fetch ----------
{
  const savedCatalog = C.parseGoCatalog(goPayload, Date.parse("2026-12-23T02:30:00Z"));
  const h = createHarness({ saved: { catalog: savedCatalog } });
  check("fresh stored catalog avoids startup fetch", h.requests.length === 0, h.requests);
  const peak = pillFor(h);
  check("stored catalog renders peak pill immediately", peak?.label === "Peak usage ×2", peak);
  // Flat model hides the pill and reports flat via toast command.
  h.setModel({ providerID: "opencode-go", modelID: "glm-5.3" });
  await tick();
  await tick();
  check("flat Go model hides pill", pillFor(h) === null);
  const cmd = h.commands.find((c) => c.slash?.name === "peak-usage");
  const run = cmd.run();
  await tick();
  await h.respond(goPayload);
  await run;
  check("flat Go model command reports Flat pricing", h.toasts.at(-1)?.title === "Flat pricing", h.toasts.at(-1));
  (h.dispose as () => void)();
  h.restore();
}

console.log(failed === 0 ? "ALL PASS" : `${failed} FAILURE(S)`);
process.exit(failed === 0 ? 0 : 1);
