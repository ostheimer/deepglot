import test from "node:test";
import assert from "node:assert/strict";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { reserveDispatch, reserveRecovery, TranslationRecoveryLimit } from "@/lib/translation-recovery";
import { superviseAllowance } from "@/lib/translation-allocation";
import { resolveTranslationProviderConfig } from "@/lib/translation-config";
import { translateTexts } from "@/lib/translation";
import { testDatabaseUrl } from "../helpers/test-database";

// Only a fresh disposable database: these are deployment-wide, persistent rows.
const isolated = testDatabaseUrl("DEEPGLOT_ALLOCATION_TEST_DATABASE_URL");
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

// Runs after the test above on the same disposable database, never in parallel.
test("monthly renewal grants each period once and announces an end without renewal",
  { skip: !isolated || isolated !== resolveDatabaseUrl() }, async t => {
    const { db } = await import("@/lib/db");
    const original = process.env;
    const to = "ops@example.invalid";
    t.after(async () => { process.env = original; await db.$disconnect(); });
    const base = { VERCEL_ENV: "production", TRANSLATION_PROVIDER: "openai", OPENAI_API_KEY: "fixture",
      TRANSLATION_RECOVERY_MODE: "regular", TRANSLATION_REGULAR_DAILY_CENTS: "2000", TRANSLATION_REGULAR_PER_MINUTE: "14",
      CLOUDFLARE_ACCOUNT_ID: "fixture", CLOUDFLARE_EMAIL_API_TOKEN: "fixture",
      EMAIL_FROM: "sender@example.invalid", DEEPGLOT_TRANSLATION_ALERT_EMAIL: to };
    // Fixture amounts: 10,000 usable units fit exactly three of these requests.
    const before: Record<string, string | undefined> = { ...base,
      TRANSLATION_ALLOCATION_START: "2031-11-12T00:00:00Z", TRANSLATION_ALLOCATION_END: "2031-12-12T00:00:00Z",
      TRANSLATION_ALLOCATION_CENTS: "3", TRANSLATION_ALLOCATION_RESERVE_CENTS: "2",
      TRANSLATION_ALLOCATION_NEXT_END: "2031-12-31T00:00:00Z",
      TRANSLATION_ALLOCATION_NEXT_CENTS: "2", TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS: "1" };
    const monthly = { ...before, TRANSLATION_ALLOCATION_RENEW: "monthly" };
    const off = { ...before, TRANSLATION_ALLOCATION_RENEW: "off" };
    process.env = { ...original, ...before } as NodeJS.ProcessEnv;
    const chain = [resolveTranslationProviderConfig({ env: before })];
    const input = { texts: ["One"], sourceLang: "en", targetLang: "de" };
    const clock = t.mock.timers;
    clock.enable({ apis: ["Date"], now: Date.parse("2031-11-20T00:00:00Z") });
    const at = (time: string) => clock.setTime(Date.parse(time));
    const mails: Array<{ subject: string; text: string }> = [];
    let mailWorks = true;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.match(url, /api\.cloudflare\.com/);
      if (!mailWorks) return Response.json({ success: false }, { status: 500 });
      mails.push(JSON.parse(String(init.body)));
      return Response.json({ success: true, result: { queued: [to] } });
    });
    t.mock.method(console, "warn", () => {});
    const errors = t.mock.method(console, "error", () => {});
    t.mock.method(console, "info", () => {});
    const endings = () => mails.filter(mail => mail.subject.includes("ends without renewal"));
    const row = () => db.rateLimitBucket.findUniqueOrThrow({ where: { id: "translation:allocation" } });
    const wipe = () => db.rateLimitBucket.deleteMany({ where: { scope: { startsWith: "translation:" } } });
    /** Ten simultaneous requests in a fresh minute, spread over the given deployments. */
    const admitted = async (...deployments: Array<typeof before>) => {
      clock.tick(60_000);
      const results = await Promise.allSettled(Array.from({ length: 10 },
        (_, index) => reserveRecovery(chain, [input], deployments[index % deployments.length])));
      for (const result of results) {
        if (result.status === "rejected") assert.ok(result.reason instanceof TranslationRecoveryLimit);
      }
      return results.filter(result => result.status === "fulfilled").length;
    };
    await wipe();

    await t.test("switching on during the running window changes no booking and leaves no gap", async () => {
      assert.equal(await admitted(before), 3);
      const booked = await row();
      assert.equal(await admitted(monthly), 0);
      assert.deepEqual(await row(), booked);
      const pins = await db.rateLimitBucket.findMany({ where: { scope: "translation:allocation:renewal" } });
      assert.equal(pins.length, 1);
      assert.equal(pins[0].count, 0);
      assert.equal(await superviseAllowance(monthly), "renewing");
      at("2031-12-12T00:00:00Z");
      assert.equal(await admitted(before, monthly), 3);
      assert.equal(await admitted(monthly), 0);
      assert.equal((await row()).createdAt.toISOString(), "2031-12-12T00:00:00.000Z");
    });

    await t.test("a request from the old period cannot dispatch or book after the change", async () => {
      const early = { ...monthly };
      at("2031-12-30T23:59:59.999Z");
      const last = await row();
      const stale = new Date();
      // An already booked call that is still queued when the period changes.
      await db.rateLimitBucket.update({ where: { id: "translation:allocation" }, data: { count: 0 } });
      const queued = await reserveDispatch(chain, [input], early);
      queued.assertCurrent();
      clock.tick(1);
      assert.throws(() => queued.assertCurrent(), TranslationRecoveryLimit);
      await assert.rejects(reserveRecovery(chain, [input], early, undefined, stale), TranslationRecoveryLimit);
      assert.equal((await row()).subjectHash, last.subjectHash);
    });

    await t.test("simultaneous requests at each month change share one grant", async () => {
      // The deployment without renewal stays closed, whatever it races against.
      assert.equal(await admitted(before), 0);
      for (const [time, from, until] of [
        ["2031-12-31T00:01:00Z", "2031-12-31", "2032-01-31"],
        ["2032-01-31T00:00:00Z", "2032-01-31", "2032-02-29"],
        ["2032-02-29T00:00:00Z", "2032-02-29", "2032-03-31"],
      ]) {
        at(time);
        assert.equal(await admitted(monthly, monthly, before), 3);
        assert.equal(await admitted(monthly), 0);
        const current = await row();
        assert.equal(current.createdAt.toISOString().slice(0, 10), from);
        assert.equal(current.resetAt.toISOString().slice(0, 10), until);
      }
    });

    await t.test("missing, broken or changed settings never refill the running period", async () => {
      const spent = await row();
      for (const edit of [
        { TRANSLATION_ALLOCATION_RENEW: undefined }, { TRANSLATION_ALLOCATION_RENEW: "month" },
        { TRANSLATION_ALLOCATION_NEXT_CENTS: "9" }, { TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS: undefined },
        { TRANSLATION_ALLOCATION_NEXT_END: "2031-12-30T00:00:00Z" }, { TRANSLATION_ALLOCATION_START: undefined },
        { TRANSLATION_RECOVERY_MODE: "off" }, { TRANSLATION_ALLOCATION_RENEW: "off" }, {},
      ]) {
        assert.equal(await admitted({ ...monthly, ...edit }), 0, JSON.stringify(edit));
        assert.deepEqual(await row(), spent);
      }
      assert.equal(await admitted(base), 0);
    });

    await t.test("idle months grant nothing and a new amount starts with the next period", async () => {
      at("2032-06-10T00:00:00Z");
      assert.equal(await admitted(monthly), 3);
      assert.equal(await admitted(monthly), 0);
      assert.equal((await row()).createdAt.toISOString(), "2032-05-31T00:00:00.000Z");
      const raised = { ...monthly, TRANSLATION_ALLOCATION_NEXT_CENTS: "3" };
      assert.equal(await admitted(raised), 0);
      at("2032-06-30T00:00:00Z");
      // Whichever amount books first owns the month. The other stays closed.
      const first = await admitted(raised, monthly);
      const owner = await row();
      const rest = await admitted(raised, monthly) + await admitted(raised, monthly);
      const { count, createdAt, subjectHash } = await row();
      assert.equal(subjectHash, owner.subjectHash);
      assert.equal(count * first, owner.count * (first + rest));
      assert.ok(count <= 20_000);
      assert.equal(createdAt.toISOString(), "2032-06-30T00:00:00.000Z");
    });

    await t.test("switching off finishes the open period, opens no other and warns once", async () => {
      at("2032-07-31T00:00:00Z");
      clock.tick(60_000);
      await reserveRecovery(chain, [input], monthly);
      assert.equal(await admitted(off), 2);
      assert.equal(await superviseAllowance(off, new Date("2032-08-09T23:00:00Z")), "scheduled");
      assert.equal(endings().length, 0);
      assert.equal(await superviseAllowance(off, new Date("2032-08-10T01:00:00Z")), "notified");
      assert.equal(await superviseAllowance(off, new Date("2032-08-11T01:00:00Z")), "notified");
      assert.equal(endings().length, 1);
      assert.match(endings()[0].text, /2032-08-31 00:00 UTC/);
      at("2032-08-31T00:00:00Z");
      assert.equal(await admitted(off), 0);
      assert.equal(await superviseAllowance(off), "notified");
      assert.equal(endings().length, 1);
      // An explicit restart uses the current month. It cannot revive the last one.
      assert.equal(await admitted(monthly, off), 3);
    });

    await t.test("losing the setting stops the open period at once and is announced", async () => {
      const lost = { ...monthly, TRANSLATION_ALLOCATION_RENEW: undefined };
      assert.equal(await admitted(lost), 0);
      assert.equal(await superviseAllowance(lost), "notified");
      assert.equal(await superviseAllowance(lost), "notified");
      assert.equal(endings().length, 2);
      assert.match(endings()[1].text, /have stopped/);
      assert.doesNotMatch(JSON.stringify(endings()), /cents|USD|\$/i);
    });

    await t.test("the notice needs no traffic, survives failures and parallel runs, and is sent once", async () => {
      await wipe();
      mails.length = 0;
      at("2031-11-20T00:00:00Z");
      clock.tick(60_000);
      await reserveRecovery(chain, [input], before);
      mails.length = 0;
      assert.equal(await superviseAllowance(before, new Date("2031-12-09T23:59:00Z")), "scheduled");
      // 21 days before the end of the recorded successor, not of the first window.
      mailWorks = false;
      const failures = errors.mock.callCount();
      assert.equal(await superviseAllowance(before, new Date("2031-12-10T03:27:00Z")), "notice-failed");
      assert.equal(errors.mock.callCount(), failures + 1);
      delete process.env.DEEPGLOT_TRANSLATION_ALERT_EMAIL;
      assert.equal(await superviseAllowance(before, new Date("2031-12-11T03:27:00Z")), "notice-failed");
      process.env.DEEPGLOT_TRANSLATION_ALERT_EMAIL = to;
      mailWorks = true;
      const third = new Date("2031-12-11T05:27:00Z");
      const runs = await Promise.all(Array.from({ length: 5 }, () => superviseAllowance(before, third)));
      assert.ok(runs.includes("notified"));
      assert.ok(runs.every(status => status === "notified" || status === "notice-pending"));
      for (const day of ["2031-12-12", "2031-12-20", "2032-01-20"]) {
        assert.equal(await superviseAllowance(before, new Date(`${day}T03:27:00Z`)), "notified");
      }
      assert.equal(endings().length, 1);
      assert.match(endings()[0].text, /2031-12-31 00:00 UTC/);
    });

    await t.test("the daily run records the renewal without traffic, a late switch waits for the next month", async () => {
      at("2031-12-20T00:00:00Z");
      assert.equal(await superviseAllowance({ ...monthly, TRANSLATION_RECOVERY_MODE: "off" }), "notified");
      assert.equal(await superviseAllowance(monthly), "renewing");
      at("2031-12-31T00:00:00Z");
      assert.equal(await admitted(monthly), 3);
      await wipe();
      at("2031-12-05T00:00:00Z");
      await admitted(before);
      at("2032-01-05T00:00:00Z");
      assert.equal(await admitted(monthly), 0);
      assert.equal(await superviseAllowance(monthly), "waiting");
      at("2032-01-31T00:00:00Z");
      assert.equal(await admitted(monthly), 3);
    });

    await t.test("a stop inside a period neither uses up nor hides behind the notice about its end", async () => {
      const broken = { ...before, TRANSLATION_ALLOCATION_NEXT_CENTS: "x" };
      for (const stopFirst of [true, false]) {
        await wipe();
        at("2031-11-20T00:00:00Z");
        await admitted(before);
        at("2031-12-12T00:00:00Z");
        assert.equal(await admitted(before), 3);
        mails.length = 0;
        for (const settings of stopFirst ? [broken, broken, before, before] : [before, before, broken, broken]) {
          assert.equal(await superviseAllowance(settings), "notified");
        }
        assert.equal(endings().length, 2);
        assert.match(endings()[stopFirst ? 0 : 1].text, /have stopped/);
        assert.match(endings()[stopFirst ? 1 : 0].text, /stop on 2031-12-31/);
        at("2032-01-02T00:00:00Z");
        assert.equal(await superviseAllowance(before), "notified");
        assert.equal(endings().length, 2);
      }
    });

    await t.test("a renewal that waits for the next month is announced once with its start", async () => {
      mails.length = 0;
      assert.equal(await superviseAllowance(monthly), "waiting");
      assert.equal(await superviseAllowance(monthly), "waiting");
      assert.equal(mails.length, 1);
      assert.match(mails[0].text, /paused until 2032-01-31 00:00 UTC/);
      at("2032-01-31T00:00:00Z");
      assert.equal(await admitted(monthly), 3);
      assert.equal(await superviseAllowance(monthly), "renewing");
    });

    await t.test("an unused first window is not reported as renewing while its successor cannot open", async () => {
      await wipe();
      at("2031-11-20T00:00:00Z");
      await db.rateLimitBucket.create({ data: { id: "translation:allocation", scope: "translation:allocation",
        subjectHash: "earlier", count: 1, resetAt: new Date("2031-11-12T00:00:00Z") } });
      assert.equal(await superviseAllowance(monthly), "scheduled");
      assert.equal(await admitted(monthly), 3);
      assert.equal(await superviseAllowance(monthly), "renewing");
      at("2032-01-31T00:00:00Z");
      assert.equal(await admitted(monthly), 3);
    });

    await t.test("a lost spend row stays closed", async () => {
      await db.rateLimitBucket.delete({ where: { id: "translation:allocation" } });
      assert.equal(await admitted(monthly), 0);
      assert.equal(await db.rateLimitBucket.count({ where: { id: "translation:allocation" } }), 0);
    });

    await t.test("the existing daily route runs the check, requires the secret and reports failures", async () => {
      const { GET } = await import("@/app/api/cron/audit-retention/route");
      const { NextRequest } = await import("next/server");
      const call = (secret?: string) => GET(new NextRequest("http://localhost/api/cron/audit-retention",
        { headers: secret ? { authorization: `Bearer ${secret}` } : {} }));
      process.env.CRON_SECRET = "fixture-secret";
      assert.equal((await call("wrong")).status, 401);
      mailWorks = false;
      const failed = await call("fixture-secret");
      assert.equal(failed.status, 500);
      assert.equal((await failed.json()).translationAllowance, "notice-failed");
      mailWorks = true;
      clock.tick(86_400_000);
      const sent = await call("fixture-secret");
      assert.equal(sent.status, 200);
      assert.equal((await sent.json()).translationAllowance, "notified");
      await wipe();
    });
  });
