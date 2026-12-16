import test from "node:test";
import assert from "node:assert/strict";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { reserveRecovery, TranslationRecoveryLimit } from "@/lib/translation-recovery";
import { resolveTranslationProviderConfig } from "@/lib/translation-config";
import { translateTexts } from "@/lib/translation";

// Only a fresh disposable database: these are deployment-wide, persistent rows.
const isolated = process.env.DEEPGLOT_ALLOCATION_TEST_DATABASE_URL;
test("shared allocation survives refusals, simultaneous attempts and stale deployments",
  { skip: !isolated || isolated !== resolveDatabaseUrl() }, async t => {
    const { db } = await import("@/lib/db");
    t.after(async () => { await db.$disconnect(); });
    const stats = async () => Object.fromEntries((await db.rateLimitBucket.findMany({
      where: { scope: { startsWith: "translation:" } },
    })).map(row => [row.scope, row.count]));
    assert.deepEqual(await stats(), {});
    const original = process.env;
    process.env = { ...original, CLOUDFLARE_ACCOUNT_ID: "fixture", CLOUDFLARE_EMAIL_API_TOKEN: "fixture",
      EMAIL_FROM: "sender@example.invalid", DEEPGLOT_TRANSLATION_ALERT_EMAIL: "ops@example.invalid" };
    t.after(() => { process.env = original; });
    const start = Date.now();
    const iso = (delta: number) => new Date(start + delta).toISOString();
    const previous = { VERCEL_ENV: "production", TRANSLATION_PROVIDER: "openai", OPENAI_API_KEY: "fixture",
      TRANSLATION_RECOVERY_MODE: "regular", TRANSLATION_REGULAR_DAILY_CENTS: "12" };
    const env = { ...previous, TRANSLATION_ALLOCATION_START: iso(-60_000),
      TRANSLATION_ALLOCATION_END: iso(2 * 86_400_000),
      TRANSLATION_ALLOCATION_CENTS: "2", TRANSLATION_ALLOCATION_RESERVE_CENTS: "1" };
    const chain = [resolveTranslationProviderConfig({ env })];
    const input = { texts: ["One"], sourceLang: "en", targetLang: "de" };
    let notices = 0;
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url.includes("api.cloudflare.com")) {
        notices++;
        return Response.json({ success: true, result: { queued: ["ops@example.invalid"] } });
      }
      attempts++;
      return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    });
    // A legacy request can lose admission at the daily counter after it has
    // claimed pace. Neither this nor a newly activated guard may strand slots.
    const past = new Date(start - 2 * 86_400_000);
    const low = { ...previous, TRANSLATION_REGULAR_DAILY_CENTS: "1" };
    await reserveRecovery(chain, Array(3).fill(input), low, undefined, past);
    const before = await stats();
    await assert.rejects(reserveRecovery(chain, [input], low, undefined, past), TranslationRecoveryLimit);
    assert.deepEqual(await stats(), before);
    const batch = Array(7).fill(input);
    await assert.rejects(reserveRecovery(chain, batch, env), TranslationRecoveryLimit);
    const empty = await stats();
    assert.equal(empty["translation:allocation"], 0);
    assert.equal(notices, 1);
    await assert.rejects(reserveRecovery(chain, batch, previous), TranslationRecoveryLimit);
    assert.deepEqual(await stats(), empty);
    const race = await Promise.allSettled(Array.from({ length: 10 },
      () => reserveRecovery(chain, [input], env)));
    assert.equal(race.filter(result => result.status === "fulfilled").length, 3);
    const booked = await stats();
    assert.equal(booked["translation:restart:minute"], 3);
    assert.equal(booked["translation:restart:micros"], booked["translation:allocation"]);
    await assert.rejects(reserveRecovery(chain, [input], env, undefined, new Date(start + 86_400_000)),
      TranslationRecoveryLimit);
    assert.deepEqual(await stats(), booked);
    assert.equal(notices, 1);
    const next = { ...env, TRANSLATION_ALLOCATION_START: env.TRANSLATION_ALLOCATION_END,
      TRANSLATION_ALLOCATION_END: iso(3 * 86_400_000), TRANSLATION_ALLOCATION_CENTS: "4" };
    const clock = t.mock.timers;
    clock.enable({ apis: ["Date"], now: start + 2 * 86_400_000 });
    await assert.rejects(reserveRecovery(chain, batch, previous), TranslationRecoveryLimit);
    // Values supplied only after the cutover cannot arm a successor.
    await assert.rejects(reserveRecovery(chain, [input], { ...env,
      TRANSLATION_ALLOCATION_NEXT_END: next.TRANSLATION_ALLOCATION_END,
      TRANSLATION_ALLOCATION_NEXT_CENTS: next.TRANSLATION_ALLOCATION_CENTS,
      TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS: "1",
    }), TranslationRecoveryLimit);
    await reserveRecovery(chain, batch, next);
    assert.equal((await stats())["translation:restart:minute"], 7);
    const scheduled = { ...next, TRANSLATION_ALLOCATION_NEXT_END: iso(4 * 86_400_000),
      TRANSLATION_ALLOCATION_NEXT_CENTS: "2", TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS: "1" };
    const windowRow = () => db.rateLimitBucket.findUniqueOrThrow({ where: { id: "translation:allocation" } });
    const first = await windowRow();
    // Even a paced-out request may record the schedule. It cannot reset spend.
    await assert.rejects(reserveRecovery(chain, [input], scheduled), TranslationRecoveryLimit);
    assert.deepEqual(await windowRow(), first);
    clock.tick(86_400_000 - 1);
    const fallback = { ...scheduled, TRANSLATION_REGULAR_GEMINI: "approved",
      TRANSLATION_FALLBACK_PROVIDERS: "gemini", GEMINI_API_KEY: "fixture" };
    t.mock.method(console, "warn", () => {});
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url.includes("api.cloudflare.com")) {
        notices++;
        return Response.json({ success: true, result: { queued: ["ops@example.invalid"] } });
      }
      attempts++;
      clock.tick(1);
      return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    });
    await assert.rejects(translateTexts(input, fallback), TranslationRecoveryLimit);
    assert.equal(attempts, 1);
    assert.equal(notices, 2);
    assert.equal((await windowRow()).subjectHash, first.subjectHash);
    const oldTime = new Date(start + 3 * 86_400_000 - 1);
    await assert.rejects(reserveRecovery(chain, [input], next), TranslationRecoveryLimit);
    await assert.rejects(reserveRecovery(chain, [input], {
      ...scheduled, TRANSLATION_ALLOCATION_NEXT_CENTS: "8",
    }), TranslationRecoveryLimit);
    const crossing = await Promise.allSettled(Array.from({ length: 10 },
      () => reserveRecovery(chain, [input], scheduled)));
    assert.equal(crossing.filter(result => result.status === "fulfilled").length, 3);
    const second = await windowRow();
    assert.notEqual(second.subjectHash, first.subjectHash);
    assert.equal(second.count, booked["translation:allocation"]);
    assert.equal(+second.createdAt, +first.resetAt);
    assert.equal((await stats())["translation:restart:minute"], 5);
    assert.equal(notices, 3);
    await assert.rejects(reserveRecovery(chain, [input], next, undefined, oldTime), TranslationRecoveryLimit);
    assert.deepEqual(await windowRow(), second);
    clock.tick(86_400_000);
    await assert.rejects(reserveRecovery(chain, [input], scheduled), TranslationRecoveryLimit);
    assert.deepEqual(await windowRow(), second);
    assert.equal(notices, 3);

    // Continue on the same isolated ledger, after both earlier windows ended.
    const repairEnv = { ...previous, TRANSLATION_ALLOCATION_START: iso(4 * 86_400_000),
      TRANSLATION_ALLOCATION_END: iso(5 * 86_400_000),
      TRANSLATION_ALLOCATION_CENTS: "10", TRANSLATION_ALLOCATION_RESERVE_CENTS: "1",
      TRANSLATION_ALLOCATION_NEXT_END: iso(6 * 86_400_000),
      TRANSLATION_ALLOCATION_NEXT_CENTS: "10", TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS: "1" };
    const texts = ["Read the guide", "Open the window"];
    const request = { texts, sourceLang: "en", targetLang: "tr" };
    const batches: string[][] = [];
    let dispatches = 0;
    const options = { scriptCheckOriginals: texts, onProviderDispatch: () => { dispatches++; } };
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const batch = JSON.parse(JSON.parse(String(init.body)).messages[1].content).texts;
      batches.push(batch);
      const translations = batch.length === 1 ? [{ text: "Kılavuzu okuyun" }]
        : [{ text: "Kılavuzu порталдан okuyun" }, { text: "Pencereyi açın" }];
      return Response.json({ model: "gpt-6-luna", choices: [{ message: {
        content: JSON.stringify({ translations }),
      } }] });
    });

    await t.test("a repair waiting for tenant approval cannot spend across the cutover", async () => {
      clock.tick(86_400_000 - 1);
      const receipts: unknown[] = [];
      const result = await translateTexts(request, repairEnv, null, { ...options, spendControl: {
        beforeAttempt: async (_candidate, batch) => {
          if (batch.texts.length === 1) clock.tick(1);
          return { maxOutputUnits: 2000, settle: async usage => { receipts.push(usage); } };
        },
      } });
      assert.deepEqual(result.map(r => r.text), [texts[0], "Pencereyi açın"]);
      assert.equal(result[0].originalFallback, true);
      assert.deepEqual(batches, [texts]);
      assert.equal(dispatches, 1);
      assert.deepEqual(receipts, [undefined, { inputUnits: 0, outputUnits: 0 }]);
      assert.equal(+(await windowRow()).resetAt, Date.now());
      assert.equal((await stats())["translation:restart:minute"], 2);
    });

    await t.test("a fresh repair in the scheduled successor books only the affected text", async () => {
      const before = await stats();
      const result = await translateTexts(request, repairEnv, null, options);
      assert.deepEqual(result.map(r => r.text), ["Kılavuzu okuyun", "Pencereyi açın"]);
      assert.deepEqual(batches.slice(1), [texts, [texts[0]]]);
      assert.equal(dispatches, 3);
      const after = await stats();
      assert.equal(after["translation:restart:minute"], 4);
      assert.equal(after["translation:allocation"],
        after["translation:restart:micros"] - before["translation:restart:micros"]);
      assert.equal(+(await windowRow()).createdAt, Date.now());
    });

    await t.test("expiry at the last provider check cannot leave a phantom dispatch or hold", async () => {
      clock.tick(86_400_000 - 1);
      const receipts: unknown[] = [];
      const result = await translateTexts(request, repairEnv, null, { ...options, spendControl: {
        beforeAttempt: async (_candidate, batch) => ({
          get maxOutputUnits() {
            // Simulate the last millisecond passing as the dispatch is prepared.
            if (batch.texts.length === 1) clock.tick(1);
            return 2000;
          },
          settle: async usage => { receipts.push(usage); },
        }),
      } });
      assert.equal(result[0].originalFallback, true);
      assert.equal(result[1].text, "Pencereyi açın");
      assert.deepEqual(batches.slice(3), [texts]);
      assert.equal(dispatches, batches.length);
      assert.deepEqual(receipts, [undefined, { inputUnits: 0, outputUnits: 0 }]);
    });
  });
