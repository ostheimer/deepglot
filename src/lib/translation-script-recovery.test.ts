import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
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
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const primary = Array.isArray(body.messages);
    calls.push(primary ? "primary" : "fallback");
    limits.push(primary ? body.max_completion_tokens : body.generationConfig.maxOutputTokens);
    if (primary && failPrimary) {
      return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    }
    const content = JSON.stringify({ translations: [{ text: wrong }, { text: valid }] });
    return Response.json(primary ? { choices: [{ message: { content } }] }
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
    calls, limits, buckets, options, grant,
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
