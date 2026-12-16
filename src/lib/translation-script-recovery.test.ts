import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AiBudgetError } from "./ai-budget-math";
import { selectAiBudgetSpendControl } from "./ai-budget-enforcement";
import { MemoryRateLimitStore, PrismaRateLimitStore } from "./rate-limit";
import { translateTexts, type TranslationExecutionOptions } from "./translation";
import { TranslationRecoveryLimit } from "./translation-recovery";

const input = { texts: ["Read the guide", "Open the window"], sourceLang: "en", targetLang: "tr" };
const wrong = "Kılavuzu порталдан okuyun";
const valid = "Pencereyi açın";
const env = {
  TRANSLATION_PROVIDER: "openai", OPENAI_API_KEY: "offline",
  VERCEL_ENV: "production", TRANSLATION_RECOVERY_PER_MINUTE: "5",
  TRANSLATION_RECOVERY_CENTS: "20",
};
const fallback = {
  GEMINI_API_KEY: "offline", TRANSLATION_RECOVERY_GEMINI: "approved",
  TRANSLATION_FALLBACK_PROVIDERS: "gemini",
};

function harness(t: TestContext, active: boolean, free = false) {
  const grant = { ...env, TRANSLATION_RECOVERY_UNTIL: new Date(Date.now() + 300_000).toISOString() };
  const counters = new MemoryRateLimitStore();
  const buckets: Array<[string, number]> = [];
  t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket",
    async (b: Parameters<typeof counters.reserveBucket>[0]) => {
      buckets.push([b.scope, b.cost ?? 1]);
      return counters.reserveBucket(b);
    });
  const calls: string[] = [];
  const limits: number[] = [];
  let dispatches = 0, missing = 0, approvals = 0, settled = 0;
  let failPrimary = false;
  const batches: string[][] = [];
  let repair: string | number = "Kılavuzu okuyun";
  let repairModel = "gpt-6-luna", rootModel = "gpt-6-luna";
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const primary = Array.isArray(body.messages);
    calls.push(primary ? "primary" : "fallback");
    limits.push(primary ? body.max_completion_tokens : body.generationConfig.maxOutputTokens);
    if (primary && failPrimary) {
      return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    }
    const batch = primary ? JSON.parse(body.messages[1].content).texts : input.texts;
    batches.push(batch);
    if (batch.length === 1 && typeof repair === "number") {
      return Response.json({ error: { code: "model_not_found" } }, { status: repair });
    }
    const translations = batch.length === 1 ? [{ text: repair }] : [{ text: wrong }, { text: valid }];
    const content = JSON.stringify({ translations });
    return Response.json(primary ? { model: batch.length === 1 ? repairModel : rootModel, choices: [{ message: { content } }] }
      : { candidates: [{ content: { parts: [{ text: content }] } }] });
  });
  const options: TranslationExecutionOptions = {
    scriptCheckOriginals: input.texts,
    onProviderDispatch: () => { dispatches++; },
    onMissingModel: () => { missing++; },
    spendControl: selectAiBudgetSpendControl(active ? "active" : "inactive", {
      beforeAttempt: async () => {
        approvals++;
        return { zeroCost: free, maxOutputUnits: 3000, settle: async () => { settled++; } };
      },
    }),
  };
  return {
    calls, limits, buckets, options, grant, batches, counters,
    primaryModel: (value: string) => { rootModel = value; },
    answer: (value: string | number, model = "gpt-6-luna") => { repair = value; repairModel = model; },
    counts: () => ({ dispatches, missing, approvals, settled }),
    failPrimary: (fail = true) => { failPrimary = fail; },
    run: async (extra: Record<string, string> = {}) => {
      const result = await translateTexts(input, { ...grant, ...extra }, null, options);
      assert.deepEqual(result.map(r => r.text), [input.texts[0], valid]);
      assert.equal(result[0].originalFallback, true);
    },
  };
}

for (const active of [false, true]) {
  test(`restart and fallback share five slots without script spending, budget active=${active}`, async t => {
    const f = harness(t, active, true);
    f.failPrimary();
    await Promise.all([f.run(fallback), f.run(fallback)]);
    assert.equal(f.calls.length, 4);
    assert.equal(f.calls.filter(c => c === "fallback").length, 2);
    assert.deepEqual(f.counts(), { dispatches: 4, missing: 2, approvals: active ? 4 : 0, settled: active ? 4 : 0 });
    assert.deepEqual(f.limits, Array(4).fill(active ? 3000 : 4096));
    assert.deepEqual(f.buckets.filter(([s]) => s.endsWith(":minute")).map(b => b[1]), [2, 2]);
    assert.equal(f.buckets.length, 6);
    await assert.rejects(f.run(fallback), TranslationRecoveryLimit);
    assert.equal(f.calls.length, 4);
    f.failPrimary(false);
    await f.run();
    await assert.rejects(f.run(), TranslationRecoveryLimit);
    assert.equal(f.calls.length, 5);
    assert.equal(f.counts().dispatches, 5);
  });
}

test("single admitted request has no paid or unbooked repair even with spare capacity", async t => {
  const f = harness(t, true);
  await f.run();
  assert.deepEqual(f.calls, ["primary"]);
  assert.deepEqual(f.counts(), { dispatches: 1, missing: 0, approvals: 1, settled: 1 });
  assert.equal(f.buckets.length, 3);
});

test("non-recovery paid results use the original without another reservation", async t => {
  const f = harness(t, true);
  await f.run({ VERCEL_ENV: "" });
  assert.deepEqual(f.calls, ["primary"]);
  assert.equal(f.counts().approvals, 1);
  assert.equal(f.buckets.length, 0);
});

for (const active of [false, true]) {
  test(`regular operation never adds a script retry to an approved fallback, budget active=${active}`, async t => {
    const f = harness(t, active, true);
    const regular = {
      ...fallback, TRANSLATION_RECOVERY_MODE: "regular",
      TRANSLATION_RECOVERY_CENTS: "", TRANSLATION_RECOVERY_UNTIL: "",
      TRANSLATION_REGULAR_DAILY_CENTS: "20", TRANSLATION_REGULAR_PER_MINUTE: "2",
      TRANSLATION_REGULAR_GEMINI: "approved",
    };
    f.failPrimary();
    await f.run(regular);
    assert.deepEqual(f.calls, ["primary", "fallback"]);
    assert.deepEqual(f.counts(), { dispatches: 2, missing: 1, approvals: active ? 2 : 0, settled: active ? 2 : 0 });
    assert.deepEqual(f.buckets.map(([scope]) => scope), ["translation:restart:minute", "translation:restart:micros"]);
    assert.equal(f.buckets[0][1], 2);
    await assert.rejects(f.run(regular), TranslationRecoveryLimit);
    assert.equal(f.calls.length, 2);
  });
}

const hosted = {
  TRANSLATION_PROVIDER: "openai", OPENAI_API_KEY: "offline",
  VERCEL_ENV: "production", TRANSLATION_RECOVERY_MODE: "regular",
  TRANSLATION_REGULAR_DAILY_CENTS: "20", TRANSLATION_REGULAR_PER_MINUTE: "2",
};

for (const active of [false, true]) {
  test(`regular Luna reserves a fresh singleton, tenant enforcement=${active}`, async t => {
    const f = harness(t, active);
    let confirmed = 0;
    f.options.onLunaResult = () => { confirmed++; };
    const results = await translateTexts(input, {
      ...hosted, AI_BUDGET_ENFORCEMENT: active ? "on" : "off",
    }, null, f.options);
    assert.deepEqual(results.map(r => r.text), ["Kılavuzu okuyun", valid]);
    assert.deepEqual(f.batches, [input.texts, [input.texts[0]]]);
    assert.deepEqual(f.calls, ["primary", "primary"]);
    assert.deepEqual(f.limits, Array(2).fill(active ? 3000 : 4096));
    assert.deepEqual(f.counts(), { dispatches: 2, missing: 0, approvals: active ? 2 : 0, settled: active ? 2 : 0 });
    assert.equal(confirmed, 2);
    assert.deepEqual(f.buckets.map(([s]) => s.split(":").pop()), ["minute", "micros", "minute", "micros"]);
    assert.ok(f.buckets[3][1] > 0 && f.buckets[3][1] < f.buckets[1][1]);
    await assert.rejects(translateTexts(input, hosted, null, f.options), TranslationRecoveryLimit);
    assert.equal(f.calls.length, 2);
  });
}

test("unapproved optional reservation cannot dispatch or erase valid siblings", async t => {
  const f = harness(t, true);
  let checks = 0;
  const control = f.options.spendControl!;
  f.options.spendControl = { beforeAttempt: async (config, batch) => {
    if (++checks === 2) throw new AiBudgetError("model_not_approved", "test");
    return control.beforeAttempt(config, batch);
  }};
  const results = await translateTexts(input, hosted, null, f.options);
  assert.equal(checks, 2);
  assert.equal(results[0].originalFallback, true);
  assert.equal(results[1].text, valid);
  assert.equal(f.calls.length, 1);
});

for (const exhausted of ["minute", "micros"]) {
  test(`no repair on refused shared ${exhausted} reservation`, async t => {
    const f = harness(t, true);
    const reserve = f.counters.reserveBucket.bind(f.counters);
    let attempts = 0;
    f.counters.reserveBucket = async b => {
      if (b.scope.endsWith(":" + exhausted) && ++attempts === 2) throw new TranslationRecoveryLimit();
      return reserve(b);
    };
    const results = await translateTexts(input, hosted, null, f.options);
    assert.equal(attempts, 2);
    assert.equal(results[0].originalFallback, true);
    assert.equal(results[1].text, valid);
    assert.equal(f.calls.length, 1);
    assert.equal(f.counts().approvals, 1);
  });
}

for (const answer of [wrong, 404, input.texts[0]]) {
  test(`failed repair uses original without a further provider hop (${typeof answer === "number" ? answer : answer === wrong ? "script" : "identity"})`, async t => {
    const f = harness(t, false);
    f.answer(answer);
    const results = await translateTexts(input, { ...hosted, ...fallback,
      TRANSLATION_REGULAR_GEMINI: "approved", TRANSLATION_REGULAR_PER_MINUTE: "4" }, null, f.options);
    assert.equal(results[0].originalFallback, true);
    assert.equal(results[1].text, valid);
    assert.deepEqual(f.calls, ["primary", "primary"]);
    assert.equal(f.counts().missing, Number(answer === 404));
    assert.deepEqual(f.buckets.filter(([s]) => s.endsWith(":minute")).map(b => b[1]), [2, 1]);
  });
}

test("regular mode respects the shared deadline and excludes customer endpoints", async t => {
  const f = harness(t, false);
  await translateTexts(input, hosted, null, { ...f.options, maxRequestTimeoutMs: 2000 });
  await translateTexts(input, hosted, { translationBaseUrl: "https://fixture.invalid" }, f.options);
  await translateTexts(input, hosted, { translationBaseUrl: "https://api.openai.com/v1" }, f.options);
  assert.equal(f.calls.length, 3);
  assert.equal(f.buckets.length, 4);
});

for (const stage of ["primary", "repair"]) {
  test(`unconfirmed Luna at ${stage} leaves the original without proof`, async t => {
    const f = harness(t, false);
    if (stage === "primary") f.primaryModel("another-model");
    else f.answer("Kılavuzu okuyun", "");
    let confirmed = 0;
    f.options.onLunaResult = () => { confirmed++; };
    const results = await translateTexts(input, hosted, null, f.options);
    assert.equal(results[0].originalFallback, true);
    assert.deepEqual(results.map(r => r.text), [input.texts[0], valid]);
    assert.equal(f.calls.length, stage === "primary" ? 1 : 2);
    assert.equal(confirmed, f.calls.length - 1);
  });
}

test("parallel regular chunks share one quality retry for the request", async t => {
  const f = harness(t, false);
  const texts = [...input.texts, "Second guide", "Open a door"];
  const results = await translateTexts({ ...input, texts }, {
    ...hosted, TRANSLATION_REGULAR_PER_MINUTE: "4", TRANSLATION_CHUNK_SIZE: "2",
  }, null, { ...f.options, scriptCheckOriginals: texts });
  assert.deepEqual(results.map(r => r.text), ["Kılavuzu okuyun", valid, texts[2], valid]);
  assert.equal(results[2].originalFallback, true);
  assert.deepEqual(f.batches.filter(b => b.length === 1), [[texts[0]]]);
  assert.deepEqual(f.buckets.filter(([s]) => s.endsWith(":minute")).map(b => b[1]), [2, 1]);
});

test("no regular retry when tenant enforcement lacks its gate or the root was a singleton", async t => {
  const f = harness(t, false);
  f.answer(wrong);
  const denied = await translateTexts(input, { ...hosted, AI_BUDGET_ENFORCEMENT: "on" }, null, f.options);
  const single = await translateTexts({ ...input, texts: [input.texts[0]] }, hosted, null, f.options);
  assert.equal(denied[0].originalFallback, true);
  assert.equal(single[0].originalFallback, true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.buckets.length, 4);
});

test("regular repair rechecks hosted approval after the individual gate", async t => {
  const f = harness(t, true);
  const settings = { ...hosted };
  const gate = f.options.spendControl!;
  f.options.spendControl = { beforeAttempt: async (candidate, batch) => {
    const approval = await gate.beforeAttempt(candidate, batch);
    if (batch.texts.length === 1) settings.TRANSLATION_RECOVERY_MODE = "trial";
    return approval;
  } };
  const result = await translateTexts(input, settings, null, f.options);
  assert.equal(result[0].originalFallback, true);
  assert.equal(result[1].text, valid);
  assert.deepEqual(f.calls, ["primary"]);
  assert.deepEqual(f.counts(), { dispatches: 1, missing: 0, approvals: 2, settled: 2 });
});

test("the last primary check rejects a newly required allocation before counting a dispatch", async t => {
  const f = harness(t, true);
  const settings: Record<string, string> = { ...hosted };
  const receipts: unknown[] = [];
  f.options.spendControl = { beforeAttempt: async () => ({
    get maxOutputUnits() {
      Object.assign(settings, {
        TRANSLATION_ALLOCATION_START: new Date(Date.now() - 60_000).toISOString(),
        TRANSLATION_ALLOCATION_END: new Date(Date.now() + 60_000).toISOString(),
        TRANSLATION_ALLOCATION_CENTS: "10", TRANSLATION_ALLOCATION_RESERVE_CENTS: "1",
      });
      return 2000;
    },
    settle: async usage => { receipts.push(usage); },
  }) };
  await assert.rejects(translateTexts(input, settings, null, f.options), TranslationRecoveryLimit);
  assert.deepEqual(f.calls, []);
  assert.equal(f.counts().dispatches, 0);
  assert.deepEqual(receipts, [{ inputUnits: 0, outputUnits: 0 }]);
});
