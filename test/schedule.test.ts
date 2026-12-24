import test from "node:test";
import assert from "node:assert/strict";
import * as S from "../gui/shared/schedule.js";

const utc = (text) => Date.parse(`${text}Z`);

function classifyOk(
  compiled: Parameters<typeof S.classifyOpenRouterEndpoints>[0],
  now: number,
  leadMs = 3_600_000,
) {
  const plan = S.classifyOpenRouterEndpoints(compiled, now, leadMs);
  if (plan.status !== "ok") throw new Error(`classifyOpenRouterEndpoints failed: ${plan.reason}`);
  return plan;
}

const OFFICIAL_WEEKDAY_WINDOWS = [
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

test("parseClock and parseDay accept catalog encodings only", () => {
  assert.equal(S.parseClock("01:00"), 60);
  assert.equal(S.parseClock("1:00"), 60);
  assert.equal(S.parseClock("01:00:00"), 60);
  assert.equal(S.parseClock("24:00"), 1440);
  assert.equal(S.parseClock("24:01"), null);
  assert.equal(S.parseClock("01:00:30"), null);
  assert.equal(S.parseClock("1:5"), null);
  assert.equal(S.parseClock(60), null);

  assert.equal(S.parseDay("sun"), 0);
  assert.equal(S.parseDay("mon"), 1);
  assert.equal(S.parseDay("Monday"), 1);
  assert.equal(S.parseDay("sat"), 6);
  assert.equal(S.parseDay(3), 3);
  assert.equal(S.parseDay("monkey"), null);
  assert.equal(S.parseDay(7), null);
  assert.equal(S.parseDay(null), null);
});

test("official OpenCode Go weekday windows evaluate at exact boundaries", () => {
  const rule = S.buildRule(OFFICIAL_WEEKDAY_WINDOWS);
  assert.equal(rule.status, "ok");
  assert.equal(rule.maxFactor, 2);
  assert.equal(S.hasPeakWindows(rule), true);
  assert.equal(S.formatWindows(rule), "Mon–Fri 01:00–04:00 and 06:00–10:00 UTC");

  // Wednesday 2026-12-23, one second before the first peak window ends.
  const beforeEnd = S.evaluate(rule, utc("2026-12-23T03:59:59"));
  assert.deepEqual(
    { status: beforeEnd.status, factor: beforeEnd.factor, kind: beforeEnd.next.kind, at: beforeEnd.next.at },
    { status: "peak", factor: 2, kind: "peak-end", at: utc("2026-12-23T04:00:00") },
  );

  // Exactly 04:00 UTC is off-peak; next window starts at 06:00.
  const atFour = S.evaluate(rule, utc("2026-12-23T04:00:00"));
  assert.deepEqual(
    { status: atFour.status, factor: atFour.factor, kind: atFour.next.kind, at: atFour.next.at },
    { status: "offpeak", factor: 1, kind: "peak-start", at: utc("2026-12-23T06:00:00") },
  );

  // Exactly 06:00 UTC is peak; it ends exactly at 10:00.
  const atSix = S.evaluate(rule, utc("2026-12-23T06:00:00"));
  assert.equal(atSix.status, "peak");
  assert.equal(atSix.next.kind, "peak-end");
  assert.equal(atSix.next.at, utc("2026-12-23T10:00:00"));

  const atTen = S.evaluate(rule, utc("2026-12-23T10:00:00"));
  assert.equal(atTen.status, "offpeak");
  assert.equal(atTen.next.kind, "peak-start");
  assert.equal(atTen.next.at, utc("2026-12-24T01:00:00"));
});

test("next transition crosses weekends correctly", () => {
  const rule = S.buildRule(OFFICIAL_WEEKDAY_WINDOWS);

  // Friday after the second window: nothing until Monday 01:00 UTC.
  const friday = S.evaluate(rule, utc("2026-12-25T10:00:00"));
  assert.equal(friday.status, "offpeak");
  assert.equal(friday.next.kind, "peak-start");
  assert.equal(friday.next.at, utc("2026-12-28T01:00:00"));

  // Saturday midday and Sunday night both point at Monday 01:00 UTC.
  for (const instant of ["2026-12-26T14:00:00", "2026-12-27T23:00:00", "2026-12-28T00:59:59"]) {
    const state = S.evaluate(rule, utc(instant));
    assert.equal(state.peak, false, instant);
    assert.equal(state.next.at, utc("2026-12-28T01:00:00"), instant);
  }

  // Monday 01:00 UTC starts peak.
  assert.equal(S.factorAt(rule, utc("2026-12-28T01:00:00")), 2);
  // Friday 03:59:59 is peak and ends one second later.
  const fridayPeak = S.evaluate(rule, utc("2026-12-25T03:59:59"));
  assert.equal(fridayPeak.peak, true);
  assert.equal(fridayPeak.next.at, utc("2026-12-25T04:00:00"));
});

test("changed schedules and factors are applied without code changes", () => {
  const rule = S.buildRule([
    {
      when: { utc_days: { in: ["sat", "sun"] }, all: [{ utc_hours: { gte: "14:00" } }, { utc_hours: { lt: "16:00" } }] },
      factor: 3,
    },
  ]);
  assert.equal(rule.status, "ok");
  assert.equal(rule.maxFactor, 3);
  assert.equal(S.formatWindows(rule), "Sat–Sun 14:00–16:00 UTC");
  assert.equal(S.evaluate(rule, utc("2026-12-26T14:00:00")).factor, 3);
  assert.equal(S.evaluate(rule, utc("2026-12-26T15:59:59")).peak, true);
  assert.equal(S.evaluate(rule, utc("2026-12-26T16:00:00")).peak, false);
  assert.equal(S.evaluate(rule, utc("2026-12-21T14:00:00")).peak, false);
  const friday = S.evaluate(rule, utc("2026-12-25T10:00:00"));
  assert.equal(friday.next.kind, "peak-start");
  assert.equal(friday.next.at, utc("2026-12-26T14:00:00"));
});

test("overnight windows wrap across midnight and split at the day boundary", () => {
  const rule = S.buildRule([
    {
      when: { any: [{ utc_hours: { gte: "23:00" } }, { utc_hours: { lt: "02:00" } }] },
      factor: 2,
    },
  ]);
  assert.equal(rule.status, "ok");
  assert.equal(S.formatWindows(rule), "Daily 00:00–02:00 and 23:00–24:00 UTC");
  assert.equal(S.evaluate(rule, utc("2026-12-23T00:30:00")).peak, true);
  assert.equal(S.evaluate(rule, utc("2026-12-23T01:59:59")).peak, true);
  assert.equal(S.evaluate(rule, utc("2026-12-23T02:00:00")).peak, false);
  assert.equal(S.evaluate(rule, utc("2026-12-23T22:59:59")).peak, false);
  const before = S.evaluate(rule, utc("2026-12-23T22:59:59"));
  assert.equal(before.next.kind, "peak-start");
  assert.equal(before.next.at, utc("2026-12-23T23:00:00"));
});

test("overlapping multipliers compose while preserving the baseline peak state", () => {
  const rule = S.buildRule([
    { when: { utc_days: { in: ["sat"] } }, factor: 2 },
    { when: { utc_days: { in: ["sat"] }, utc_hours: { gte: "10:00", lt: "12:00" } }, factor: 3 },
  ]);
  assert.equal(rule.status, "ok");
  assert.equal(rule.maxFactor, 6);
  const overlap = S.evaluate(rule, utc("2026-12-26T10:30:00"));
  assert.equal(overlap.factor, 6);
  assert.equal(overlap.peak, true);
  assert.equal(overlap.next.kind, "change");
  assert.equal(overlap.next.at, utc("2026-12-26T12:00:00"));
  assert.equal(overlap.next.factor, 2);
  const after = S.evaluate(rule, utc("2026-12-26T12:00:00"));
  assert.equal(after.factor, 2);
  assert.equal(after.next.kind, "peak-end");
  assert.equal(after.next.at, utc("2026-12-27T00:00:00"));
});

test("unsupported conditions and factor shapes never guess off-peak", () => {
  for (const multipliers of [
    "not-an-array",
    [{ when: { holiday: "CN" }, factor: 2 }],
    [{ when: { utc_hours: { between: ["01:00", "04:00"] } }, factor: 2 }],
    [{ when: { utc_hours: { gte: "25:00" } }, factor: 2 }],
    [{ when: { utc_days: { in: ["funday"] } }, factor: 2 }],
    [{ when: { all: [] }, factor: 2 }],
    [{ when: { any: "nope" }, factor: 2 }],
    [{ factor: { text: { input: { price: 2 } } } }],
    [{ when: { utc_hours: { gte: "01:00" } }, factor: "2" }],
    [{ when: { utc_hours: { gte: "01:00" } }, factor: Number.NaN }],
    [null],
  ]) {
    const rule = S.buildRule(multipliers);
    assert.equal(rule.status, "unsupported", JSON.stringify(multipliers));
    assert.equal(S.hasPeakWindows(rule), false);
    const state = S.evaluate(rule, utc("2026-12-23T02:00:00"));
    assert.deepEqual(state, { status: "unsupported", peak: false, factor: 1, next: null });
    assert.equal(S.formatWindows(rule), "No peak windows");
  }
});

test("flat and always-on schedules behave predictably", () => {
  const flat = S.buildRule([]);
  assert.equal(flat.status, "ok");
  assert.equal(S.hasPeakWindows(flat), false);
  assert.equal(flat.maxFactor, 1);
  assert.equal(S.formatWindows(flat), "No peak windows");
  const flatState = S.evaluate(flat, utc("2026-12-23T02:00:00"));
  assert.equal(flatState.status, "offpeak");
  assert.equal(flatState.next, null);

  const factoredOne = S.buildRule([{ when: { utc_hours: { gte: "01:00" } }, factor: 1 }]);
  assert.equal(factoredOne.status, "ok");
  assert.equal(S.hasPeakWindows(factoredOne), false);

  const always = S.buildRule([{ factor: 2 }]);
  assert.equal(always.status, "ok");
  assert.equal(always.maxFactor, 2);
  assert.equal(always.profile[0], 2);
  assert.equal(S.hasPeakWindows(always), true);
  assert.equal(S.evaluate(always, utc("2026-12-23T02:00:00")).peak, true);
  assert.equal(S.evaluate(always, utc("2026-12-23T02:00:00")).next, null);
  assert.equal(S.formatWindows(always), "Daily 00:00–24:00 UTC");
});

test("condition combinators and descriptor operators evaluate", () => {
  assert.equal(
    S.evaluateCondition({ not: { utc_days: { in: ["sat", "sun"] } } }, 3, 120),
    true,
  );
  assert.equal(
    S.evaluateCondition({ not: { utc_days: { in: ["sat", "sun"] } } }, 6, 120),
    false,
  );
  assert.equal(S.evaluateCondition({ utc_hours: { eq: "02:00" } }, 1, 120), true);
  assert.equal(S.evaluateCondition({ utc_hours: { ne: "02:00" } }, 1, 120), false);
  assert.equal(S.evaluateCondition({ utc_hours: { gte: "02:00", lte: "02:00" } }, 1, 120), true);
  assert.equal(S.evaluateCondition({ utc_hours: { gt: "02:00" } }, 1, 120), false);
  assert.equal(S.evaluateCondition({ utc_minutes: { lt: 180 } }, 1, 120), true);
  assert.equal(S.evaluateCondition({ holiday: "CN" }, 1, 120), null);
});

// ---- OpenRouter pricing.overrides -----------------------------------------

const OR_MINIMAX = {
  price: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
  overrides: [
    { utc_start: 1500, utc_end: 100, prompt: "0.000000075", completion: "0.0000003", input_cache_read: "0.0000000075" },
    { utc_start: 100, utc_end: 1500, prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000015" },
  ],
};

const OR_DEEPSEEK = {
  price: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
  overrides: [
    { utc_days: ["saturday", "sunday"], prompt: "0.00000066", completion: "0.00000198", input_cache_read: "0.000000022" },
    { utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"], utc_start: 0, utc_end: 100, prompt: "0.00000066", completion: "0.00000198", input_cache_read: "0.000000022" },
    { utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"], utc_start: 100, utc_end: 400, prompt: "0.00000132", completion: "0.00000396", input_cache_read: "0.000000044" },
    { utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"], utc_start: 400, utc_end: 600, prompt: "0.00000066", completion: "0.00000198", input_cache_read: "0.000000022" },
    { utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"], utc_start: 600, utc_end: 1000, prompt: "0.00000132", completion: "0.00000396", input_cache_read: "0.000000044" },
    { utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"], utc_start: 1000, utc_end: 0, prompt: "0.00000066", completion: "0.00000198", input_cache_read: "0.000000022" },
  ],
};

test("OpenRouter daily wrapping window yields ×2 peak and exact off-peak prices", () => {
  const rule = S.buildOpenRouterRule(OR_MINIMAX);
  assert.equal(rule.status, "ok");
  assert.equal(rule.maxFactor, 2);
  assert.equal(S.hasPeakWindows(rule), true);
  assert.equal(S.formatWindows(rule), "Daily 01:00–15:00 UTC");
  assert.deepEqual(rule.pricesByFactor["1"], { input: 0.075, output: 0.3, cacheRead: 0.0075, cacheWrite: 0 });
  assert.deepEqual(rule.pricesByFactor["2"], { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 });

  const atPeak = S.evaluate(rule, utc("2026-12-23T05:00:00"));
  assert.equal(atPeak.status, "peak");
  assert.equal(atPeak.factor, 2);
  assert.equal(atPeak.next.kind, "peak-end");
  assert.equal(atPeak.next.at, utc("2026-12-23T15:00:00"));

  const atFifteen = S.evaluate(rule, utc("2026-12-23T15:00:00"));
  assert.equal(atFifteen.status, "offpeak");
  assert.equal(atFifteen.factor, 1);
  assert.equal(atFifteen.next.kind, "peak-start");
  assert.equal(atFifteen.next.at, utc("2026-12-24T01:00:00"));

  assert.equal(S.evaluate(rule, utc("2026-12-24T00:59:59")).peak, false);
  assert.equal(S.evaluate(rule, utc("2026-12-24T01:00:00")).peak, true);
});

test("OpenRouter weekly overrides support whole-day entries and end-0 midnight windows", () => {
  const rule = S.buildOpenRouterRule(OR_DEEPSEEK);
  assert.equal(rule.status, "ok");
  assert.equal(rule.maxFactor, 2);
  assert.equal(S.formatWindows(rule), "Mon–Fri 01:00–04:00 and 06:00–10:00 UTC");
  assert.deepEqual(rule.pricesByFactor["1"], { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 });
  assert.deepEqual(rule.pricesByFactor["2"], { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 });

  const wednesdayPeak = S.evaluate(rule, utc("2026-12-23T02:00:00"));
  assert.equal(wednesdayPeak.peak, true);
  assert.equal(wednesdayPeak.next.at, utc("2026-12-23T04:00:00"));

  const wednesdayOff = S.evaluate(rule, utc("2026-12-23T05:00:00"));
  assert.equal(wednesdayOff.peak, false);
  assert.equal(wednesdayOff.next.at, utc("2026-12-23T06:00:00"));

  // The end=0 entry covers 10:00–24:00; Friday night rolls to the weekend whole-day entry.
  assert.equal(S.evaluate(rule, utc("2026-12-25T23:59:59")).peak, false);
  const fridayNight = S.evaluate(rule, utc("2026-12-25T22:00:00"));
  assert.equal(fridayNight.peak, false);
  assert.equal(fridayNight.next.at, utc("2026-12-28T01:00:00"));

  // Saturday and Sunday are off-peak all day via utc_days-only entries.
  assert.equal(S.evaluate(rule, utc("2026-12-26T02:00:00")).peak, false);
  assert.equal(S.evaluate(rule, utc("2026-12-27T08:00:00")).peak, false);
});

test("OpenRouter partial windows fall back to catalog base prices outside windows", () => {
  const rule = S.buildOpenRouterRule({
    price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
    overrides: [
      {
        utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"],
        utc_start: 900,
        utc_end: 1700,
        prompt: "0.000002",
        completion: "0.000004",
      },
    ],
  });
  assert.equal(rule.status, "ok");
  assert.equal(S.formatWindows(rule), "Mon–Fri 09:00–17:00 UTC");
  assert.deepEqual(rule.pricesByFactor["1"], { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 });
  assert.deepEqual(rule.pricesByFactor["2"], { input: 2, output: 4, cacheRead: 0.1, cacheWrite: 0 });
  assert.equal(S.evaluate(rule, utc("2026-12-23T10:00:00")).peak, true);
  assert.equal(S.evaluate(rule, utc("2026-12-26T10:00:00")).peak, false); // Saturday uses base
  const fridayEnd = S.evaluate(rule, utc("2026-12-25T17:00:00"));
  assert.equal(fridayEnd.peak, false);
  assert.equal(fridayEnd.next.at, utc("2026-12-28T09:00:00"));
});

test("OpenRouter non-uniform token prices keep exact level prices", () => {
  const rule = S.buildOpenRouterRule({
    price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
    overrides: [
      { utc_start: 100, utc_end: 200, prompt: "0.000001", completion: "0.000002", input_cache_read: "0.0000001" },
      { utc_start: 200, utc_end: 100, prompt: "0.000002", completion: "0.000006" },
    ],
  });
  assert.equal(rule.status, "ok");
  assert.equal(rule.maxFactor, 2);
  assert.deepEqual(rule.pricesByFactor["2"], { input: 2, output: 6, cacheRead: 0.1, cacheWrite: 0 });
  assert.equal(S.evaluate(rule, utc("2026-12-23T03:00:00")).factor, 2);
});

test("OpenRouter invalid, ambiguous or unknown-condition overrides are unsupported", () => {
  const base = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 };
  const cases = [
    [{ utc_start: 100, utc_end: 400, min_prompt_tokens: 200000, prompt: "0.000002" }],
    [{ utc_start: 100, prompt: "0.000002" }],
    [{ utc_end: 400, prompt: "0.000002" }],
    [{ utc_start: 100, utc_end: 100, prompt: "0.000002" }],
    [{ utc_start: 2560, utc_end: 400, prompt: "0.000002" }],
    [{ utc_start: 160, utc_end: 400, prompt: "0.000002" }],
    [{ utc_days: [], prompt: "0.000002" }],
    [{ utc_days: ["funday"], prompt: "0.000002" }],
    [{ utc_days: ["monday", "monday"], prompt: "0.000002" }],
    [{ utc_start: 100, utc_end: 400, prompt: "-1" }],
    [{ utc_start: 100, utc_end: 400, prompt: "nope" }],
    [{ utc_start: 100, utc_end: 400, future_condition: true, prompt: "0.000002" }],
    [
      { utc_start: 100, utc_end: 200, prompt: "0.000002" },
      { utc_start: 150, utc_end: 300, prompt: "0.000003" },
    ],
    [
      { utc_start: 100, utc_end: 200, prompt: "0.000002", completion: "0.000004" },
      { utc_start: 300, utc_end: 400, prompt: "0.000002", completion: "0.000008" },
    ],
  ];
  for (const overrides of cases) {
    const rule = S.buildOpenRouterRule({ price: base, overrides });
    assert.equal(rule.status, "unsupported", JSON.stringify(overrides));
    assert.equal(S.hasPeakWindows(rule), false);
    assert.equal(S.evaluate(rule, utc("2026-12-23T02:00:00")).status, "unsupported");
  }
  assert.equal(S.hasOpenRouterTimeCondition({ utc_start: 100 }), true);
  assert.equal(S.hasOpenRouterTimeCondition({ min_prompt_tokens: 200000 }), false);
  assert.equal(S.hasOpenRouterTimeCondition({ utc_days: ["saturday"] }), true);
});

test("OpenRouter single timed window is valid; flat catalogs have no peak windows", () => {
  const single = S.buildOpenRouterRule({
    price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
    overrides: [{ utc_start: 100, utc_end: 400, prompt: "0.000002" }],
  });
  assert.equal(single.status, "ok");
  assert.equal(S.formatWindows(single), "Daily 01:00–04:00 UTC");
  assert.equal(S.evaluate(single, utc("2026-12-23T02:00:00")).peak, true);
  assert.equal(S.evaluate(single, utc("2026-12-23T02:00:00")).factor, 2);
  assert.equal(S.evaluate(single, utc("2026-12-23T05:00:00")).peak, false);

  const flat = S.buildOpenRouterRule({
    price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    overrides: [],
  });
  assert.equal(flat.status, "ok");
  assert.equal(S.hasPeakWindows(flat), false);
  assert.equal(S.formatWindows(flat), "No peak windows");
  assert.equal(S.evaluate(flat, utc("2026-12-23T02:00:00")).peak, false);

  assert.equal(S.buildOpenRouterRule(null).status, "unsupported");
  assert.equal(S.buildOpenRouterRule({ price: null, overrides: [] }).status, "unsupported");
  assert.equal(S.buildOpenRouterRule({ price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, overrides: "nope" }).status, "unsupported");
  assert.equal(S.parseOpenRouterClock(1630), 990);
  assert.equal(S.parseOpenRouterClock(30), 30);
  assert.equal(S.parseOpenRouterClock("1500"), 900);
  assert.equal(S.parseOpenRouterClock(2460), null);
});

test("nextOppositeWindow returns full upcoming peak and off-peak spans", () => {
  const go = S.buildRule(OFFICIAL_WEEKDAY_WINDOWS);

  // Wednesday in the first peak window: next off-peak window is 04:00–06:00 UTC.
  assert.deepEqual(S.nextOppositeWindow(go, utc("2026-12-23T02:30:00")), {
    start: utc("2026-12-23T04:00:00"),
    end: utc("2026-12-23T06:00:00"),
    peak: false,
  });

  // Wednesday after 04:00: next peak window is 06:00–10:00 UTC.
  assert.deepEqual(S.nextOppositeWindow(go, utc("2026-12-23T04:30:00")), {
    start: utc("2026-12-23T06:00:00"),
    end: utc("2026-12-23T10:00:00"),
    peak: true,
  });

  // Friday after the second window: next peak window is Monday 01:00–04:00 UTC.
  assert.deepEqual(S.nextOppositeWindow(go, utc("2026-12-25T10:00:00")), {
    start: utc("2026-12-28T01:00:00"),
    end: utc("2026-12-28T04:00:00"),
    peak: true,
  });

  // Exact peak end boundary is already off-peak and looks for the next peak.
  assert.deepEqual(S.nextOppositeWindow(go, utc("2026-12-23T04:00:00")), {
    start: utc("2026-12-23T06:00:00"),
    end: utc("2026-12-23T10:00:00"),
    peak: true,
  });
});

test("nextOppositeWindow handles OpenRouter daily windows and overnight spans", () => {
  const minimax = S.buildOpenRouterRule(OR_MINIMAX);
  assert.deepEqual(S.nextOppositeWindow(minimax, utc("2026-12-23T05:00:00")), {
    start: utc("2026-12-23T15:00:00"),
    end: utc("2026-12-24T01:00:00"),
    peak: false,
  });
  assert.deepEqual(S.nextOppositeWindow(minimax, utc("2026-12-23T15:00:00")), {
    start: utc("2026-12-24T01:00:00"),
    end: utc("2026-12-24T15:00:00"),
    peak: true,
  });

  const overnight = S.buildRule([
    {
      when: { any: [{ utc_hours: { gte: "23:00" } }, { utc_hours: { lt: "02:00" } }] },
      factor: 2,
    },
  ]);
  assert.deepEqual(S.nextOppositeWindow(overnight, utc("2026-12-23T23:30:00")), {
    start: utc("2026-12-24T02:00:00"),
    end: utc("2026-12-24T23:00:00"),
    peak: false,
  });
});

test("nextOppositeWindow keeps one peak span across multiplier changes and handles no-window rules", () => {
  const changing = S.buildRule([
    { when: { utc_hours: { gte: "01:00", lt: "06:00" } }, factor: 2 },
    { when: { utc_hours: { gte: "03:00", lt: "04:00" } }, factor: 3 },
  ]);
  assert.deepEqual(S.nextOppositeWindow(changing, utc("2026-12-23T02:00:00")), {
    start: utc("2026-12-23T06:00:00"),
    end: utc("2026-12-24T01:00:00"),
    peak: false,
  });

  const alwaysPeak = S.buildRule([{ factor: 2 }]);
  assert.equal(S.nextOppositeWindow(alwaysPeak, utc("2026-12-23T02:00:00")), null);

  const flat = S.buildRule([]);
  assert.equal(S.nextOppositeWindow(flat, utc("2026-12-23T02:00:00")), null);

  const unsupported = S.buildRule([{ when: { holiday: "CN" }, factor: 2 }]);
  assert.equal(S.nextOppositeWindow(unsupported, utc("2026-12-23T02:00:00")), null);
});

// ---- OpenRouter endpoint-aware classification ------------------------------

function orTimed(providerName, price, overrides) {
  return { providerName, tag: providerName.toLowerCase(), price, overrides };
}

const OR_PRICE_A = { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 };
const OR_DAILY = [
  { utc_start: 1500, utc_end: 100, prompt: "0.000000075", completion: "0.0000003", input_cache_read: "0.0000000075" },
  { utc_start: 100, utc_end: 1500, prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000015" },
];

test("classifyOpenRouterEndpoints: mixed timed and flat endpoints produce Peak usage possible", () => {
  const compiled = S.compileOpenRouterEndpoints({
    timed: [orTimed("Minimax", OR_PRICE_A, OR_DAILY)],
    flat: [{ providerName: "ModelRun", tag: "modelrun" }, { providerName: "Venice", tag: "venice" }],
  });
  assert.equal(compiled.status, "ok");
  const plan = classifyOk(compiled, utc("2026-12-23T05:00:00"), 3_600_000);
  assert.equal(plan.kind, "mixed");
  assert.equal(plan.anyPeakNow, true);
  assert.equal(plan.total, 3);
  assert.equal(plan.timedCount, 1);
  assert.deepEqual(plan.factors, [2]);
  assert.equal(plan.timed[0].state.peak, true);
  assert.deepEqual(plan.nextWindow, {
    start: utc("2026-12-23T15:00:00"),
    end: utc("2026-12-24T01:00:00"),
    peak: false,
  });
});

test("classifyOpenRouterEndpoints: all endpoints peak gives same or varying labels", () => {
  const same = S.compileOpenRouterEndpoints({
    timed: [
      orTimed("Minimax", OR_PRICE_A, OR_DAILY),
      orTimed("Together", OR_PRICE_A, OR_DAILY),
    ],
    flat: [],
  });
  const samePlan = classifyOk(same, utc("2026-12-23T05:00:00"), 3_600_000);
  assert.equal(samePlan.kind, "all-peak-same");
  assert.equal(samePlan.factor, 2);
  assert.deepEqual(samePlan.factors, [2]);

  const varies = S.compileOpenRouterEndpoints({
    timed: [
      orTimed("Minimax", OR_PRICE_A, OR_DAILY),
      orTimed("MinimaxFast", OR_PRICE_A, [
        { utc_start: 100, utc_end: 1500, prompt: "0.00000045", completion: "0.0000018", input_cache_read: "0.000000045" },
      ]),
    ],
    flat: [],
  });
  const variesPlan = classifyOk(varies, utc("2026-12-23T05:00:00"), 3_600_000);
  assert.equal(variesPlan.kind, "all-peak-varies");
  assert.equal(variesPlan.factor, null);
  assert.deepEqual(variesPlan.factors, [2, 3]);
});

test("classifyOpenRouterEndpoints: off-peak lead-hour states distinguish definite vs possible soon", () => {
  const bothTimed = S.compileOpenRouterEndpoints({
    timed: [
      orTimed("A", OR_PRICE_A, OR_DAILY),
      orTimed("B", OR_PRICE_A, OR_DAILY),
    ],
    flat: [],
  });

  const soon = classifyOk(bothTimed, utc("2026-12-23T00:30:00"), 3_600_000);
  assert.equal(soon.kind, "soon");
  assert.deepEqual(soon.nextWindow, {
    start: utc("2026-12-23T01:00:00"),
    end: utc("2026-12-23T15:00:00"),
    peak: true,
  });

  const offpeak = classifyOk(bothTimed, utc("2026-12-22T23:30:00"), 3_600_000);
  assert.equal(offpeak.kind, "offpeak");
  assert.equal(offpeak.nextWindow.start, utc("2026-12-23T01:00:00"));

  const withFlat = S.compileOpenRouterEndpoints({
    timed: [orTimed("A", OR_PRICE_A, OR_DAILY)],
    flat: [{ providerName: "Flat", tag: "flat" }],
  });
  const possibleSoon = classifyOk(withFlat, utc("2026-12-23T00:30:00"), 3_600_000);
  assert.equal(possibleSoon.kind, "possible-soon");

  const staggered = S.compileOpenRouterEndpoints({
    timed: [
      orTimed("A", OR_PRICE_A, OR_DAILY),
      orTimed("B", OR_PRICE_A, [
        { utc_start: 200, utc_end: 1600, prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000015" },
        { utc_start: 1600, utc_end: 200, prompt: "0.000000075", completion: "0.0000003", input_cache_read: "0.0000000075" },
      ]),
    ],
    flat: [],
  });
  const staggeredSoon = classifyOk(staggered, utc("2026-12-23T00:30:00"), 3_600_000);
  assert.equal(staggeredSoon.kind, "possible-soon");
  assert.deepEqual(staggeredSoon.nextWindow, {
    start: utc("2026-12-23T01:00:00"),
    end: utc("2026-12-23T16:00:00"),
    peak: true,
  });
});

test("classifyOpenRouterEndpoints: different provider windows and multipliers are evaluated independently", () => {
  const compiled = S.compileOpenRouterEndpoints({
    timed: [
      orTimed("DeepSeek", { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 }, [
        { utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"], utc_start: 100, utc_end: 400, prompt: "0.00000132", completion: "0.00000396", input_cache_read: "0.000000044" },
      ]),
      orTimed("Alibaba", { input: 1.122, output: 3.366, cacheRead: 0.1122, cacheWrite: 0 }, [
        { utc_start: 0, utc_end: 1400, prompt: "0.000001122", completion: "0.000003366", input_cache_read: "0.0000001122" },
        { utc_start: 1400, utc_end: 0, prompt: "0.0000005808", completion: "0.0000017424", input_cache_read: "0.00000005808" },
      ]),
    ],
    flat: [],
  });
  // Wednesday 02:00 UTC: DeepSeek peak ×2; Alibaba peak 00:00–14:00 at a different multiplier.
  const early = classifyOk(compiled, utc("2026-12-23T02:00:00"), 3_600_000);
  assert.equal(early.kind, "all-peak-varies");
  assert.equal(early.timed.find((e) => e.providerName === "DeepSeek").state.peak, true);
  assert.equal(early.timed.find((e) => e.providerName === "Alibaba").state.peak, true);

  // Wednesday 14:30 UTC: both endpoints are off-peak; next any-peak window starts at midnight.
  const afternoon = classifyOk(compiled, utc("2026-12-23T14:30:00"), 3_600_000);
  assert.equal(afternoon.kind, "offpeak");
  assert.deepEqual(afternoon.nextWindow, {
    start: utc("2026-12-24T00:00:00"),
    end: utc("2026-12-24T14:00:00"),
    peak: true,
  });

  // Thursday 00:30 UTC: Alibaba is already in peak, DeepSeek starts at 01:00 -> mixed.
  const beforePeak = classifyOk(compiled, utc("2026-12-24T00:30:00"), 3_600_000);
  assert.equal(beforePeak.kind, "mixed");
  assert.equal(beforePeak.timed.find((e) => e.providerName === "DeepSeek").state.peak, false);
  assert.equal(beforePeak.timed.find((e) => e.providerName === "Alibaba").state.peak, true);
});

test("compile/classify OpenRouter endpoints handle flat sets, malformed data and unsupported endpoints", () => {
  const flat = S.compileOpenRouterEndpoints({ timed: [], flat: [{ providerName: "Flat", tag: "flat" }] });
  assert.equal(flat.status, "ok");
  assert.equal(classifyOk(flat, utc("2026-12-23T05:00:00"), 3_600_000).kind, "flat");

  assert.equal(S.compileOpenRouterEndpoints(null).status, "unsupported");
  assert.equal(S.compileOpenRouterEndpoints({ timed: "no", flat: [] }).status, "unsupported");

  const bad = S.compileOpenRouterEndpoints({
    timed: [{ providerName: "Bad", tag: "bad", price: null, overrides: OR_DAILY }],
    flat: [],
  });
  assert.equal(bad.status, "unsupported");
  assert.match(bad.reason, /Bad/);

  const badCondition = S.compileOpenRouterEndpoints({
    timed: [
      {
        providerName: "BadCondition",
        tag: "bad",
        price: OR_PRICE_A,
        overrides: [{ utc_start: 100, utc_end: 400, min_prompt_tokens: 1000, prompt: "0.000002" }],
      },
    ],
    flat: [],
  });
  assert.equal(badCondition.status, "unsupported");
  assert.equal(S.classifyOpenRouterEndpoints(badCondition, utc("2026-12-23T02:00:00")).status, "unsupported");
});

test("compileOpenRouterEndpoints treats time overrides with no price spread as flat", () => {
  const identicalWindows = [
    { utc_start: 100, utc_end: 1500, prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000015" },
    { utc_start: 1500, utc_end: 100, prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000015" },
  ];
  const flatTimed = {
    providerName: "SamePrice",
    tag: "same-price",
    price: OR_PRICE_A,
    overrides: identicalWindows,
  };

  const only = S.compileOpenRouterEndpoints({ timed: [flatTimed], flat: [] });
  assert.equal(only.status, "ok");
  assert.equal(only.timed.length, 0);
  assert.deepEqual(only.flat, [{ providerName: "SamePrice", tag: "same-price" }]);
  const onlyPlan = classifyOk(only, utc("2026-12-23T05:00:00"), 3_600_000);
  assert.equal(onlyPlan.kind, "flat");
  assert.equal(onlyPlan.nextWindow, null);

  const withRealPeak = S.compileOpenRouterEndpoints({
    timed: [flatTimed, orTimed("Minimax", OR_PRICE_A, OR_DAILY)],
    flat: [],
  });
  assert.equal(withRealPeak.status, "ok");
  assert.equal(withRealPeak.timed.length, 1);
  assert.deepEqual(withRealPeak.flat, [{ providerName: "SamePrice", tag: "same-price" }]);

  const peakPlan = classifyOk(withRealPeak, utc("2026-12-23T05:00:00"), 3_600_000);
  assert.equal(peakPlan.kind, "mixed");
  assert.equal(peakPlan.timed.length, 1);
  assert.equal(peakPlan.flat.length, 1);

  const beforePeak = classifyOk(withRealPeak, utc("2026-12-23T00:30:00"), 3_600_000);
  assert.equal(beforePeak.kind, "possible-soon", "a flat endpoint prevents a definitive Peak Usage Soon");
});
