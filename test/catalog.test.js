const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../gui/shared/catalog.js");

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

const sample = {
  object: "list",
  data: [
    {
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash 1214",
      canonical_id: "deepseek/deepseek-v4.1-flash-1214",
      cost: {
        text: {
          input: { price: 0.15, cache: { read: 0.003 } },
          output: { price: 0.6 },
        },
        multipliers: WEEKDAY_PEAK,
      },
    },
    {
      id: "glm-5.3",
      name: "GLM-5.3",
      cost: { text: { input: { price: 1.4, cache: { read: 0.26 } }, output: { price: 4.4 } } },
    },
    {
      id: "bad-cost",
      name: "Bad cost",
      cost: { text: { input: { price: "0.1" }, output: { price: 1 } } },
    },
    { id: "no-cost" },
    { name: "missing id", cost: { text: { input: { price: 1 }, output: { price: 2 } } } },
  ],
};

test("parseGoCatalog keeps priced models and ignores malformed entries", () => {
  const catalog = C.parseGoCatalog(sample, 1234);
  assert.ok(catalog);
  assert.equal(catalog.version, 1);
  assert.equal(catalog.fetchedAt, 1234);
  assert.deepEqual(Object.keys(catalog.models).sort(), ["deepseek-v4.1-flash", "glm-5.3"]);
  assert.deepEqual(catalog.models["deepseek-v4.1-flash"], {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash 1214",
    canonicalId: "deepseek/deepseek-v4.1-flash-1214",
    price: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
    multipliers: WEEKDAY_PEAK,
  });
  assert.deepEqual(catalog.models["glm-5.3"].multipliers, []);
  assert.equal(catalog.models["glm-5.3"].name, "GLM-5.3");
});

test("parseGoCatalog accepts arrays, defaults missing fields, and rejects empty payloads", () => {
  const fromArray = C.parseGoCatalog(
    [{ id: "m", cost: { text: { input: { price: 0 }, output: { price: 0 } } } }],
    50,
  );
  assert.equal(fromArray.models.m.name, "m");
  assert.equal(fromArray.models.m.canonicalId, "");
  assert.deepEqual(fromArray.models.m.price, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(fromArray.models.m.multipliers, []);
  assert.equal(C.parseGoCatalog({ data: [] }, 1), null);
  assert.equal(C.parseGoCatalog(null, 1), null);
  assert.equal(C.parseGoCatalog("nope", 1), null);
});

test("normalizeCachedCatalog round-trips JSON-safe data and rejects corruption", () => {
  const catalog = C.parseGoCatalog(sample, 999);
  const roundTrip = JSON.parse(JSON.stringify(catalog));
  assert.deepEqual(C.normalizeCachedCatalog(roundTrip), catalog);

  assert.equal(C.normalizeCachedCatalog(null), null);
  assert.equal(C.normalizeCachedCatalog({ version: 2, fetchedAt: 1, models: catalog.models }), null);
  assert.equal(C.normalizeCachedCatalog({ version: 1, fetchedAt: "soon", models: catalog.models }), null);
  assert.equal(C.normalizeCachedCatalog({ version: 1, fetchedAt: 1, models: {} }), null);
  assert.equal(C.normalizeCachedCatalog({ version: 1, fetchedAt: 1, models: [] }), null);
  assert.equal(
    C.normalizeCachedCatalog({ version: 1, fetchedAt: 1, models: { m: { id: "m", price: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, multipliers: "no" } } }),
    null,
  );
  assert.equal(
    C.normalizeCachedCatalog({ version: 1, fetchedAt: 1, models: { m: { id: "other", price: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, multipliers: [] } } }),
    null,
  );
});

test("findGoModel resolves exact ids, provider-prefixed ids and canonical ids", () => {
  const catalog = C.parseGoCatalog(sample, 1);
  const exact = catalog.models["deepseek-v4.1-flash"];
  assert.equal(C.findGoModel(catalog, "deepseek-v4.1-flash"), exact);
  assert.equal(C.findGoModel(catalog, "opencode-go/deepseek-v4.1-flash"), exact);
  assert.equal(C.findGoModel(catalog, "deepseek/deepseek-v4.1-flash-1214"), exact);
  assert.equal(C.findGoModel(catalog, "glm-5.3"), catalog.models["glm-5.3"]);
  assert.equal(C.findGoModel(catalog, "deepseek-v4-pro"), null);
  assert.equal(C.findGoModel(null, "glm-5.3"), null);
  assert.equal(C.findGoModel(catalog, ""), null);
});

test("formatUsd keeps small cache-read rates readable", () => {
  assert.equal(C.formatUsd(0.15), "$0.15");
  assert.equal(C.formatUsd(0.6), "$0.60");
  assert.equal(C.formatUsd(0.003), "$0.003");
  assert.equal(C.formatUsd(0.006), "$0.006");
  assert.equal(C.formatUsd(0.022), "$0.022");
  assert.equal(C.formatUsd(0.0003), "$0.0003");
  assert.equal(C.formatUsd(1.32), "$1.32");
  assert.equal(C.formatUsd(12), "$12.00");
  assert.equal(C.formatUsd(0), "$0.00");
  assert.equal(C.formatUsd(Number.NaN), "$—");
});

test("formatFactor and formatRemaining produce compact labels", () => {
  assert.equal(C.formatFactor(2), "×2");
  assert.equal(C.formatFactor(1.5), "×1.5");
  assert.equal(C.formatFactor(1.3333), "×1.33");
  assert.equal(C.formatRemaining(0), "now");
  assert.equal(C.formatRemaining(-50), "now");
  assert.equal(C.formatRemaining(30_000), "30s");
  assert.equal(C.formatRemaining(90_000), "1m");
  assert.equal(C.formatRemaining(1_500_000), "25m");
  assert.equal(C.formatRemaining(3_600_000), "1h");
  assert.equal(C.formatRemaining(5_100_000), "1h 25m");
  assert.equal(C.formatRemaining(90_000_000), "1d 1h");
  assert.equal(C.formatRemaining(86_400_000), "1d");
});

// ---- OpenRouter endpoint catalog -------------------------------------------

const orEndpointPayload = {
  data: {
    id: "minimax/minimax-m3.1-flash",
    name: "MiniMax: MiniMax M3.1 Flash",
    endpoints: [
      {
        provider_name: "ModelRun",
        tag: "modelrun/fp4",
        pricing: {
          prompt: "0.00000009",
          completion: "0.00000045",
          input_cache_read: "0.0000000075",
        },
      },
      {
        provider_name: "Minimax",
        tag: "minimax",
        pricing: {
          prompt: "0.00000015",
          completion: "0.0000006",
          input_cache_read: "0.000000015",
          overrides: [
            { utc_start: 1500, utc_end: 100, prompt: "0.000000075", completion: "0.0000003", input_cache_read: "0.0000000075" },
            { utc_start: 100, utc_end: 1500, prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000015" },
          ],
        },
      },
      {
        provider_name: "Venice",
        tag: "venice",
        pricing: {
          prompt: "0.0000000975",
          completion: "0.00000039",
          input_cache_read: "0.00000000975",
          overrides: [{ min_prompt_tokens: 200000, prompt: "0.000002" }],
        },
      },
      { provider_name: "Freebie", tag: "freebie" },
    ],
  },
};

test("openRouterEndpointsUrl encodes model path segments", () => {
  assert.equal(
    C.openRouterEndpointsUrl("minimax/minimax-m3.1-flash"),
    "https://openrouter.ai/api/v1/models/minimax/minimax-m3.1-flash/endpoints",
  );
  assert.equal(
    C.openRouterEndpointsUrl("~deepseek/deepseek-pro-latest"),
    "https://openrouter.ai/api/v1/models/~deepseek/deepseek-pro-latest/endpoints",
  );
  assert.equal(
    C.openRouterEndpointsUrl("openai/gpt-6:free"),
    "https://openrouter.ai/api/v1/models/openai/gpt-6%3Afree/endpoints",
  );
});

test("parseOpenRouterEndpointCatalog splits timed and flat endpoints", () => {
  const model = C.parseOpenRouterEndpointCatalog(orEndpointPayload);
  assert.ok(model);
  assert.equal(model.id, "minimax/minimax-m3.1-flash");
  assert.equal(model.name, "MiniMax: MiniMax M3.1 Flash");
  assert.equal(model.timed.length, 1);
  assert.deepEqual(model.timed[0], {
    providerName: "Minimax",
    tag: "minimax",
    price: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
    overrides: [
      { utc_start: 1500, utc_end: 100, prompt: "0.000000075", completion: "0.0000003", input_cache_read: "0.0000000075" },
      { utc_start: 100, utc_end: 1500, prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000015" },
    ],
  });
  assert.deepEqual(model.flat, [
    { providerName: "ModelRun", tag: "modelrun/fp4" },
    { providerName: "Venice", tag: "venice" },
    { providerName: "Freebie", tag: "freebie" },
  ]);
});

test("parseOpenRouterEndpointCatalog uses the requested id as cache key and handles empty lists", () => {
  const aliased = C.parseOpenRouterEndpointCatalog(orEndpointPayload, "requested/id");
  assert.equal(aliased.id, "requested/id");
  assert.equal(aliased.name, "MiniMax: MiniMax M3.1 Flash");

  const empty = C.parseOpenRouterEndpointCatalog({
    data: { id: "~deepseek/deepseek-pro-latest", name: "DeepSeek: DeepSeek Pro Latest", endpoints: [] },
  });
  assert.deepEqual(empty, {
    id: "~deepseek/deepseek-pro-latest",
    name: "DeepSeek: DeepSeek Pro Latest",
    timed: [],
    flat: [],
  });

  assert.equal(C.parseOpenRouterEndpointCatalog(null), null);
  assert.equal(C.parseOpenRouterEndpointCatalog({ data: {} }), null);
  assert.equal(C.parseOpenRouterEndpointCatalog({ data: { id: "a/b", endpoints: "nope" } }), null);
  assert.equal(C.parseOpenRouterEndpointCatalog({ data: { endpoints: [] } }), null);
});

test("parseOpenRouterEndpointCatalog keeps timed endpoints with invalid base price for later rejection", () => {
  const model = C.parseOpenRouterEndpointCatalog({
    data: {
      id: "a/b",
      endpoints: [
        {
          provider_name: "Broken",
          tag: "broken",
          pricing: {
            prompt: "nope",
            completion: "0.000001",
            overrides: [{ utc_start: 100, utc_end: 400, prompt: "0.000002" }],
          },
        },
      ],
    },
  });
  assert.equal(model.timed.length, 1);
  assert.equal(model.timed[0].price, null);
  assert.equal(model.timed[0].overrides.length, 1);
});

test("normalizeOpenRouterEndpointCache round-trips and validates cached endpoint maps", () => {
  const model = C.parseOpenRouterEndpointCatalog(orEndpointPayload, "minimax/minimax-m3.1-flash");
  const cache = {
    version: 1,
    models: {
      [model.id]: {
        fetchedAt: 1234,
        id: model.id,
        name: model.name,
        timed: model.timed,
        flat: model.flat,
      },
    },
  };
  const normalized = C.normalizeOpenRouterEndpointCache(JSON.parse(JSON.stringify(cache)));
  assert.deepEqual(normalized, cache);
  assert.deepEqual(C.normalizeOpenRouterEndpointCache({ version: 1, models: {} }), { version: 1, models: {} });

  const base = cache.models[model.id];
  assert.equal(C.normalizeOpenRouterEndpointCache(null), null);
  assert.equal(C.normalizeOpenRouterEndpointCache({ version: 2, models: {} }), null);
  assert.equal(C.normalizeOpenRouterEndpointCache({ version: 1, models: [] }), null);
  assert.equal(
    C.normalizeOpenRouterEndpointCache({ version: 1, models: { other: base } }),
    null,
  );
  assert.equal(
    C.normalizeOpenRouterEndpointCache({ version: 1, models: { [model.id]: { ...base, fetchedAt: "soon" } } }),
    null,
  );
  assert.equal(
    C.normalizeOpenRouterEndpointCache({
      version: 1,
      models: { [model.id]: { ...base, timed: [{ ...base.timed[0], price: null }] } },
    }).models[model.id].timed[0].price,
    null,
    "timed endpoint with an invalid base price may be cached as null",
  );
  assert.equal(
    C.normalizeOpenRouterEndpointCache({
      version: 1,
      models: { [model.id]: { ...base, timed: [{ ...base.timed[0], overrides: [{ min_prompt_tokens: 1 }] }] } },
    }),
    null,
  );
  assert.equal(
    C.normalizeOpenRouterEndpointCache({
      version: 1,
      models: { [model.id]: { ...base, flat: [{ providerName: "", tag: "x" }] } },
    }),
    null,
  );
});
