import test from "node:test";
import assert from "node:assert/strict";
import { translateTexts } from "./translation";
import { getRecommendedModels, needsRecovery, resolveTranslationProviderConfig } from "./translation-config";

import { MemoryRateLimitStore, PrismaRateLimitStore } from "./rate-limit";
import {
  recordTranslationFailure, reserveRecovery, TranslationRecoveryLimit,
  TranslationRecoveryOversize,
} from "./translation-recovery";
import { sendTranslationFailureAlert } from "./email";

const input = { texts: ["Hallo"], sourceLang: "de", targetLang: "en" };
const env = { TRANSLATION_PROVIDER: "openai", OPENAI_API_KEY: "fixture",
  GEMINI_API_KEY: "fixture", TRANSLATION_FALLBACK_PROVIDERS: "gemini" };

test("only a structured missing model 404 reaches the configured fallback once", async t => {
  const calls: string[] = [];
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => warnings.push(line));
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("openai.com")) {
      calls.push("openai");
      return Response.json({ error: { code: "model_not_found", message: "private-marker" } }, { status: 404 });
    }
    calls.push("gemini");
    const text = JSON.stringify({ translations: [{ text: "Hello" }] });
    return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
  });
  assert.equal((await translateTexts(input, env))[0].text, "Hello");
  assert.deepEqual(calls, ["openai", "gemini"]);
  assert.match(warnings.join(), /model_not_found/);
  assert.doesNotMatch(warnings.join(), /private-marker/);
});

test("wrong endpoint, auth, invalid JSON and message substrings cannot trigger fallback", async t => {
  t.mock.method(console, "error", () => {});
  let calls = 0;
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => { calls++; return response; });
  for (const [status, body] of [[404, "model_not_found"], [404, '{"error":{"message":"model_not_found 500"}}'],
    [401, '{"error":{"code":"model_not_found"}}'], [403, "quota"], [400, "network"]] as const) {
    response = new Response(body, { status });
    calls = 0;
    await assert.rejects(translateTexts(input, env));
    assert.equal(calls, 1);
  }
});

test("Luna is the default, with no sampling parameter or hidden reasoning", async t => {
  let payload: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    payload = JSON.parse(String(init.body));
    const content = JSON.stringify({ translations: [{ text: "Hello" }] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  await translateTexts(input, env);
  assert.equal(payload.model, "gpt-6-luna");
  assert.equal(payload.reasoning_effort, "none");
  assert.equal(payload.temperature, undefined);
  assert.equal(getRecommendedModels("openrouter")[0], "openai/gpt-6-luna");
  assert.equal(resolveTranslationProviderConfig({ env, settings: { translationModel: "custom" } }).model, "custom");
});

test("hosted recovery without a cap never dispatches, including a stale override", async t => {
  t.mock.method(console, "error", () => {});
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return new Response("", { status: 400 }); });
  for (const model of [undefined, "gpt-5-mini"]) {
    await assert.rejects(translateTexts(input, { ...env, VERCEL_ENV: "production",
      OPENAI_TRANSLATION_MODEL: model }), /recovery/i);
  }
  assert.equal(calls, 0);
});

const now = new Date("2026-12-16T08:00:00Z");
const grant = { ...env, TRANSLATION_RECOVERY_PER_MINUTE: "5", VERCEL_ENV: "production", TRANSLATION_RECOVERY_CENTS: "20",
  TRANSLATION_RECOVERY_UNTIL: new Date(+now + 600_000).toISOString() };
const luna = resolveTranslationProviderConfig({ env });
const gemini = resolveTranslationProviderConfig({ env: { ...env, TRANSLATION_PROVIDER: "gemini" } });

test("recovery requires a valid grant, reviewed model, host and explicit Gemini approval", async () => {
  const store = new MemoryRateLimitStore();
  for (const config of [gemini, { ...luna, model: "custom" }, { ...luna, baseUrl: "https://fixture.invalid" }]) {
    await assert.rejects(reserveRecovery([config], [input], grant, store, now), TranslationRecoveryLimit);
  }
  for (const override of [{ TRANSLATION_RECOVERY_CENTS: "101" }, { TRANSLATION_RECOVERY_CENTS: "0" },
    { TRANSLATION_RECOVERY_UNTIL: "bad" }, { TRANSLATION_RECOVERY_UNTIL: now.toISOString() }]) {
    await assert.rejects(reserveRecovery([luna], [input], { ...grant, ...override }, store, now), TranslationRecoveryLimit);
  }
  await assert.rejects(reserveRecovery([luna], Array(6).fill(input), grant, store, now), TranslationRecoveryOversize);
  await assert.rejects(reserveRecovery([luna], [{ ...input, texts: ["X".repeat(33_000)] }], grant, store, now), TranslationRecoveryOversize);
  assert.equal(await reserveRecovery([luna, gemini], Array(2).fill(input),
    { ...grant, TRANSLATION_RECOVERY_GEMINI: "approved" }, store, now), 4096);
  await assert.rejects(reserveRecovery([luna], Array(3).fill(input), grant, store, now), TranslationRecoveryLimit);
});

test("shared cap covers parallel retries beyond the first minute and fails closed on store errors", async () => {
  const store = new MemoryRateLimitStore();
  const tiny = { ...grant, TRANSLATION_RECOVERY_CENTS: "1" };
  const attempts = await Promise.allSettled(Array.from({ length: 10 },
    () => reserveRecovery([luna], [input], tiny, store, now)));
  assert.equal(attempts.filter(x => x.status === "fulfilled").length, 1);
  await assert.rejects(reserveRecovery([luna], [input], tiny, store, new Date(+now + 61_000)), TranslationRecoveryLimit);
  store.reserveBucket = async () => { throw new Error("offline"); };
  await assert.rejects(reserveRecovery([luna], [input], grant, store, now), TranslationRecoveryLimit);
});

test("oversized batches never dispatch and two parallel batches cannot split the remaining slots", async t => {
  const store = new MemoryRateLimitStore();
  t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", store.reserveBucket.bind(store));
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    attempts++;
    const body = JSON.parse(String(init.body));
    const { texts } = JSON.parse(body.messages[1].content);
    assert.equal(body.max_completion_tokens, 4096);
    const content = JSON.stringify({ translations: texts.map(() => ({ text: "Hello" })) });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const active = { ...grant, TRANSLATION_RECOVERY_GEMINI: "approved",
    TRANSLATION_RECOVERY_UNTIL: new Date(Date.now() + 300_000).toISOString() };
  const batch = { ...input, texts: Array(50).fill("Hallo") };
  await assert.rejects(translateTexts(batch, active), TranslationRecoveryOversize);
  assert.equal(attempts, 0);
  const smaller = { ...input, texts: Array(12).fill("Hallo") };
  const pair = await Promise.allSettled([translateTexts(smaller, active), translateTexts(smaller, active)]);
  assert.equal(pair.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(pair.filter(result => result.status === "rejected" && result.reason instanceof TranslationRecoveryLimit).length, 1);
  assert.equal(attempts, 2);
  await assert.rejects(translateTexts(input, active), TranslationRecoveryLimit);
  assert.equal(attempts, 2);
});

test("parallel failures trigger one operations warning, isolated errors expire and mail errors stay contained", async t => {
  t.mock.method(console, "error", () => {});
  const store = new MemoryRateLimitStore();
  let notices = 0;
  const fail = (time: Date) => recordTranslationFailure(async () => { notices++; throw new Error("offline"); }, store, time);
  for (let i = 0; i < 4; i++) await fail(now);
  await fail(new Date(+now + 301_000));
  assert.equal(notices, 0);
  await Promise.all(Array.from({ length: 20 }, () => fail(new Date(+now + 302_000))));
  assert.equal(notices, 1);
  for (let i = 0; i < 5; i++) await fail(new Date(+now + 4_000_000));
  assert.equal(notices, 2);
});

test("alert uses only the configured operations address and checks recipient acceptance", async t => {
  const original = process.env;
  process.env = { ...original, CLOUDFLARE_ACCOUNT_ID: "fixture", CLOUDFLARE_EMAIL_API_TOKEN: "fixture",
    EMAIL_FROM: "sender@example.invalid", DEEPGLOT_TRANSLATION_ALERT_EMAIL: "" };
  t.after(() => { process.env = original; });
  let calls = 0;
  const to = "ops@example.invalid";
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    calls++;
    const payload = JSON.parse(String(options.body));
    assert.deepEqual(Object.keys(payload).sort(), ["from", "subject", "text", "to"]);
    assert.equal(payload.to, to);
    return Response.json({ success: true, result: { queued: calls === 1 ? [] : [to] } });
  });
  assert.equal(await sendTranslationFailureAlert(), false);
  assert.equal(calls, 0);
  process.env.DEEPGLOT_TRANSLATION_ALERT_EMAIL = to;
  assert.equal(await sendTranslationFailureAlert(), false);
  assert.equal(await sendTranslationFailureAlert(), true);
});

test("retired environment pins resolve to Luna only for official endpoints, preserving project choices", () => {
  for (const [provider, prefix, retired, replacement] of [
    ["openai", "OPENAI", "gpt-5-mini", "gpt-6-luna"],
    ["openrouter", "OPENROUTER", "openai/gpt-5-mini", "openai/gpt-6-luna"],
  ]) {
    for (const key of [prefix + "_TRANSLATION_MODEL", "TRANSLATION_MODEL"]) {
      const pinned = { TRANSLATION_PROVIDER: provider, [key]: " " + retired + " " };
      assert.equal(resolveTranslationProviderConfig({ env: pinned }).model, replacement);
      assert.equal(resolveTranslationProviderConfig({ env: pinned, settings: { translationModel: retired } }).model, retired);
      assert.equal(resolveTranslationProviderConfig({ env: pinned, settings: { translationBaseUrl: "https://fixture.invalid" } }).model, retired);
    }
  }
});

test("a second grant cannot refill its allowance at the global window boundary", async () => {
  const store = new MemoryRateLimitStore();
  const next = new Date(+now + 86_400_000);
  const second = { ...grant, TRANSLATION_RECOVERY_CENTS: "2",
    TRANSLATION_RECOVERY_UNTIL: new Date(+next + 600_000).toISOString() };
  await reserveRecovery([luna], [input], grant, store, now);
  await reserveRecovery([luna], [input], second, store, new Date(+next - 90_000));
  await reserveRecovery([luna], [input], second, store, next);
  await assert.rejects(reserveRecovery([luna], [input], second, store, next), TranslationRecoveryLimit);
});

test("an active or expired grant never blocks unrelated working project models", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    const content = JSON.stringify({ translations: [{ text: "Hello" }] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  for (const delta of [300_000, -300_000]) {
    const current = { ...grant, TRANSLATION_RECOVERY_UNTIL: new Date(Date.now() + delta).toISOString() };
    assert.equal(needsRecovery(gemini, current), false);
    await translateTexts(input, current, { translationProvider: "openai", translationModel: "working-model" });
    await translateTexts(input, { ...current, TRANSLATION_API_KEY: "fixture" }, { translationProvider: "openai-compatible", translationModel: "custom",
      translationBaseUrl: "https://fixture.invalid" });
  }
  assert.equal(calls, 4);
});

test("trial minute limit is configurable down to one and never above five", async () => {
  const store = new MemoryRateLimitStore();
  for (const max of ["0", "6", "invalid"]) {
    await assert.rejects(reserveRecovery([luna], [input],
      { ...grant, TRANSLATION_RECOVERY_PER_MINUTE: max }, store, now), TranslationRecoveryLimit);
  }
  const one = { ...grant, TRANSLATION_RECOVERY_PER_MINUTE: "1" };
  await reserveRecovery([luna], [input], one, store, now);
  await assert.rejects(reserveRecovery([luna], [input], one, store, now), TranslationRecoveryLimit);
});

test("the trial cannot start unreserved singleton retries after a count mismatch", async t => {
  const store = new MemoryRateLimitStore();
  t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", store.reserveBucket.bind(store));
  t.mock.method(console, "error", () => {});
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    const content = JSON.stringify({ translations: [{ text: "Hello" }] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const active = { ...grant, TRANSLATION_RECOVERY_UNTIL: new Date(Date.now() + 300_000).toISOString() };
  await assert.rejects(translateTexts({ ...input, texts: ["Hallo", "Tag"] }, active));
  assert.equal(attempts, 1);
});

test("Luna as a fallback reserves all parallel chunks together before its first call", async t => {
  const store = new MemoryRateLimitStore();
  t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", store.reserveBucket.bind(store));
  t.mock.method(console, "warn", () => {});
  let lunaCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.includes("generativelanguage.googleapis.com")) return new Response("", { status: 503 });
    lunaCalls++;
    const body = JSON.parse(String(init.body));
    const { texts } = JSON.parse(body.messages[1].content);
    const content = JSON.stringify({ translations: texts.map(() => ({ text: "Hello" })) });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const active = { ...grant, TRANSLATION_PROVIDER: "gemini", TRANSLATION_FALLBACK_PROVIDERS: "openai",
    TRANSLATION_RECOVERY_UNTIL: new Date(Date.now() + 300_000).toISOString() };
  const batch = (size: number) => translateTexts({ ...input, texts: Array(size).fill("Hallo") }, active);
  await assert.rejects(batch(50), TranslationRecoveryOversize);
  assert.equal(lunaCalls, 0);
  assert.equal((await batch(24)).length, 24);
  assert.equal(lunaCalls, 3);
  await assert.rejects(batch(24), TranslationRecoveryLimit);
  assert.equal(lunaCalls, 3);
});

const regular = { ...env, VERCEL_ENV: "production", TRANSLATION_RECOVERY_MODE: "regular",
  TRANSLATION_REGULAR_DAILY_CENTS: "20" };

test("regular mode needs explicit separate production limits and never inherits an expired grant", async () => {
  for (const settings of [
    { ...regular, TRANSLATION_RECOVERY_MODE: "" },
    { ...regular, TRANSLATION_RECOVERY_MODE: "typo" },
    { ...regular, VERCEL_ENV: "preview" },
    { ...regular, TRANSLATION_REGULAR_DAILY_CENTS: "" },
    { ...regular, TRANSLATION_REGULAR_DAILY_CENTS: "-5" },
    { ...regular, TRANSLATION_REGULAR_DAILY_CENTS: "2001" },
    { ...regular, TRANSLATION_REGULAR_PER_MINUTE: "15" },
    { ...regular, ...grant },
    { ...grant, TRANSLATION_RECOVERY_MODE: "off" },
    { ...grant, TRANSLATION_RECOVERY_UNTIL: now.toISOString() },
  ]) {
    await assert.rejects(reserveRecovery([luna], [input], settings, new MemoryRateLimitStore(), now),
      TranslationRecoveryLimit);
  }
  await assert.rejects(reserveRecovery([luna, gemini], [input], regular, new MemoryRateLimitStore(), now),
    TranslationRecoveryLimit);
});

test("trial spend and pace survive the switch, only the daily window replenishes automatically", async () => {
  const store = new MemoryRateLimitStore();
  const low = { ...regular, TRANSLATION_REGULAR_DAILY_CENTS: "1" };
  await reserveRecovery([luna], [input], grant, store, now);
  // A tiny trial reservation plus two regular attempts cannot fit into one cent.
  await assert.rejects(reserveRecovery([luna], [input, input], low, store, new Date(+now + 700_000)),
    TranslationRecoveryLimit);
  const tomorrow = new Date(+now + 86_400_000);
  await reserveRecovery([luna], [input, input], low, store, tomorrow);
  await assert.rejects(reserveRecovery([luna], [input, input], low, store, new Date(+tomorrow + 70_000)),
    TranslationRecoveryLimit);
  await reserveRecovery([luna], [input], low, store, new Date(+tomorrow + 86_400_000));
  const shared = new MemoryRateLimitStore();
  await reserveRecovery([luna], [input], grant, shared, now);
  await assert.rejects(reserveRecovery([luna], Array(7).fill(input), regular, shared, now),
    error => error instanceof TranslationRecoveryLimit && error.retryAfter === 60);
});

test("regular Luna accepts 50 texts as one admission, with or without tenant enforcement", async t => {
  const store = new MemoryRateLimitStore();
  t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", store.reserveBucket.bind(store));
  let attempts = 0;
  let max = 4096;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    attempts++;
    assert.ok(url.includes("openai.com"));
    const body = JSON.parse(String(init.body));
    assert.equal(body.max_completion_tokens, max);
    const { texts } = JSON.parse(body.messages[1].content);
    const content = JSON.stringify({ translations: texts.map(() => ({ text: "Hello" })) });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const batch = { ...input, texts: Array(50).fill("Hallo") };
  const pair = await Promise.allSettled([translateTexts(batch, regular), translateTexts(batch, regular)]);
  assert.equal(pair.filter(result => result.status === "fulfilled" && result.value.length === 50).length, 1);
  assert.equal(pair.filter(result => result.status === "rejected" && result.reason.retryAfter === 60).length, 1);
  assert.equal(attempts, 7);
  max = 256;
  let approved = 0;
  const results = await translateTexts(batch, { ...regular, TRANSLATION_REGULAR_PER_MINUTE: "14" }, null, {
    spendControl: { beforeAttempt: async () => {
      approved++;
      return { maxOutputUnits: max, settle: async () => {} };
    } },
  });
  assert.equal(results.length, 50);
  assert.equal(approved, 7);
  assert.equal(attempts, 14);
});

test("a missing or expired recovery grant does not suppress working project models", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    const content = JSON.stringify({ translations: [{ text: "Hello" }] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  for (const settings of [{ ...env, VERCEL_ENV: "production" }, regular, { ...grant, TRANSLATION_RECOVERY_UNTIL: "2000-01-01" }]) {
    await translateTexts(input, settings, { translationProvider: "openai", translationModel: "working-model" });
  }
  assert.equal(calls, 3);
});

test("only a successful, guarded Luna response is eligible as fresh model evidence", async t => {
  const store = new MemoryRateLimitStore();
  t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", store.reserveBucket.bind(store));
  t.mock.method(console, "warn", () => {});
  let fallback = true;
  let model: string | undefined;
  let receipts = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const text = JSON.stringify({ translations: [{ text: "Hello" }] });
    if (url.includes("generativelanguage.googleapis.com")) {
      return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    }
    if (fallback) return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    return Response.json({ model, choices: [{ message: { content: text } }] });
  });
  const active = { ...grant, TRANSLATION_RECOVERY_GEMINI: "approved",
    TRANSLATION_RECOVERY_UNTIL: new Date(Date.now() + 300_000).toISOString() };
  const options = { onLunaResult: () => { receipts++; } };
  await translateTexts(input, active, null, options);
  assert.equal(receipts, 0);
  fallback = false;
  for (model of [undefined, "different-model", "gpt-6-luna-preview", "gpt-6-luna", "gpt-6-luna-2026-12-01"]) {
    const before: number = receipts;
    await translateTexts(input, regular, null, options);
    const matches = model === "gpt-6-luna" || model === "gpt-6-luna-2026-12-01";
    assert.equal(receipts, before + Number(matches));
  }
});

test("regular mode cannot inherit a more expensive trial fallback", async () => {
  const trialFallback = { ...regular, TRANSLATION_RECOVERY_GEMINI: "approved" };
  await assert.rejects(reserveRecovery([luna, gemini], [input], trialFallback, new MemoryRateLimitStore(), now),
    TranslationRecoveryLimit);
});

test("seven Luna chunks plus seven authorized fallback slots require the whole 14-slot window", async () => {
  const store = new MemoryRateLimitStore();
  const inputs = Array(7).fill(input);
  const approved = { ...regular, TRANSLATION_REGULAR_GEMINI: "approved" };
  await assert.rejects(reserveRecovery([luna, gemini], inputs, approved, store, now),
    TranslationRecoveryOversize);
  const full = { ...approved, TRANSLATION_REGULAR_PER_MINUTE: "14" };
  await reserveRecovery([luna, gemini], inputs, full, store, now);
  await assert.rejects(reserveRecovery([luna], [input], full, store, now),
    error => error instanceof TranslationRecoveryLimit && error.retryAfter === 60);
});

test("4944293906: hosted custom gateways keep their aliases and dispatch exactly once", async t => {
  const calls: Array<[string, string]> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push([url, body.model]);
    const content = JSON.stringify({ translations: [{ text: "Hello" }] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const baseUrl = "https://gateway.invalid/v1";
  for (const [provider, prefix, model] of [
    ["openai", "OPENAI", "gpt-5-mini"],
    ["openrouter", "OPENROUTER", "openai/gpt-5-mini"],
    ["openai", "OPENAI", "gpt-6-luna-2026-12-01"],
  ]) {
    const settings = { ...regular, TRANSLATION_RECOVERY_MODE: "off", TRANSLATION_PROVIDER: provider,
      [prefix + "_BASE_URL"]: baseUrl, [prefix + "_TRANSLATION_MODEL"]: model, OPENROUTER_API_KEY: "fixture" };
    await translateTexts(input, settings);
    assert.deepEqual(calls.splice(0), [[baseUrl + "/chat/completions", model]]);
  }
});

test("4944293918: a missing model books and runs only eligible hops in the configured order", async t => {
  const store = new MemoryRateLimitStore();
  t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", store.reserveBucket.bind(store));
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const calls: string[] = [];
  let failedFallback = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.includes("api.openai.com")) {
      calls.push(body.model);
      return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    }
    assert.ok(url.includes("generativelanguage.googleapis.com"));
    assert.equal(body.generationConfig.maxOutputTokens, 4096);
    calls.push("gemini");
    if (failedFallback) return new Response("", { status: 503 });
    const text = JSON.stringify({ translations: [{ text: "Hello" }] });
    return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
  });
  const active = { ...grant, OPENAI_TRANSLATION_MODEL: "other", DEEPL_API_KEY: "fixture",
    TRANSLATION_RECOVERY_GEMINI: "approved", TRANSLATION_RECOVERY_PER_MINUTE: "3",
    TRANSLATION_RECOVERY_UNTIL: new Date(Date.now() + 300_000).toISOString() };
  for (const providers of ["gemini,deepl", "deepl,gemini"]) {
    const result = await translateTexts(input, { ...active, TRANSLATION_FALLBACK_PROVIDERS: providers });
    assert.equal(result[0].text, "Hello");
    assert.deepEqual(calls.splice(0), ["other", "gemini"]);
  }
  failedFallback = true;
  await assert.rejects(translateTexts(input, { ...active, TRANSLATION_FALLBACK_PROVIDERS: "gemini,deepl" }), /503/);
  assert.deepEqual(calls, ["other", "gemini"]);
});

test("4944293928: official dated Luna cannot bypass pause or dispatch as an unapproved snapshot", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    const content = JSON.stringify({ translations: [{ text: "Hello" }] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const model = "gpt-6-luna-2026-12-01";
  for (const mode of ["off", "regular"]) {
    const settings = { ...regular, TRANSLATION_RECOVERY_MODE: mode, OPENAI_TRANSLATION_MODEL: model };
    await assert.rejects(translateTexts(input, settings), TranslationRecoveryLimit);
    await assert.rejects(translateTexts(input, settings, {
      translationProvider: "openai", translationBaseUrl: "https://API.OPENAI.COM:443/v1/chat/completions/",
      translationModel: model,
    }), TranslationRecoveryLimit);
    await assert.rejects(translateTexts(input, { ...settings, TRANSLATION_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "fixture", OPENROUTER_TRANSLATION_MODEL: "openai/" + model }), TranslationRecoveryLimit);
  }
  assert.equal(calls, 0);
});

test("hosted trial cannot start with more than one hour remaining", async () => {
  const store = new MemoryRateLimitStore();
  await assert.rejects(reserveRecovery([luna], [input],
    { ...grant, TRANSLATION_RECOVERY_UNTIL: new Date(+now + 3_600_001).toISOString() }, store, now),
    TranslationRecoveryLimit);
  await reserveRecovery([luna], [input],
    { ...grant, TRANSLATION_RECOVERY_UNTIL: new Date(+now + 3_600_000).toISOString() }, store, now);
});

for (const provider of ["openai-compatible", "ollama"] as const) {
  test(`4944293928: ${provider} respects the official Luna pause and keeps custom routing`, async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      calls.push(url);
      const content = JSON.stringify({ translations: [{ text: "Hello" }] });
      return Response.json({ choices: [{ message: { content } }] });
    });
    const settings = { ...regular, TRANSLATION_RECOVERY_MODE: "off", TRANSLATION_API_KEY: "fixture" };
    const project = { translationProvider: provider, translationModel: "gpt-6-luna-2026-12-01" };
    await assert.rejects(translateTexts(input, settings, {
      ...project, translationBaseUrl: "https://api.openai.com/v1",
    }), TranslationRecoveryLimit);
    await translateTexts(input, settings, { ...project, translationBaseUrl: "https://gateway.invalid/v1" });
    assert.deepEqual(calls, ["https://gateway.invalid/v1/chat/completions"]);
  });
}
