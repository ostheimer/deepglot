import test from "node:test";
import assert from "node:assert/strict";
import { planAllocation, readAllocation, warnAllocation, AllocationExhausted } from "./translation-allocation";
import { MemoryRateLimitStore, PrismaRateLimitStore } from "./rate-limit";
import { resolveTranslationProviderConfig } from "./translation-config";
import { reserveRecovery, TranslationRecoveryLimit } from "./translation-recovery";

const env = { VERCEL_ENV: "production", TRANSLATION_PROVIDER: "openai",
  TRANSLATION_RECOVERY_MODE: "regular", TRANSLATION_REGULAR_DAILY_CENTS: "9" };
const allocation = {
  TRANSLATION_ALLOCATION_START: "2031-02-13T04:30:00Z",
  TRANSLATION_ALLOCATION_END: "2031-03-16T05:30:00Z",
  TRANSLATION_ALLOCATION_CENTS: "8", TRANSLATION_ALLOCATION_RESERVE_CENTS: "2",
};
const now = new Date("2031-02-15T00:00:00Z");
const chain = [resolveTranslationProviderConfig({ env })];
const input = { texts: ["One"], sourceLang: "en", targetLang: "de" };

test("incomplete or inconsistent allocations cannot fall back to daily-only operation", async () => {
  for (const settings of [
    { TRANSLATION_ALLOCATION_CENTS: "8" },
    { ...allocation, TRANSLATION_ALLOCATION_RESERVE_CENTS: "0" },
    { ...allocation, TRANSLATION_ALLOCATION_RESERVE_CENTS: "8" },
    { ...allocation, TRANSLATION_ALLOCATION_CENTS: "2e1" },
    { ...allocation, TRANSLATION_ALLOCATION_CENTS: "214749" },
    { ...allocation, TRANSLATION_ALLOCATION_START: "2031-02-30T00:00:00Z" },
    { ...allocation, TRANSLATION_ALLOCATION_START: "2031-02-01T04:30:00" },
    { ...allocation, TRANSLATION_ALLOCATION_END: allocation.TRANSLATION_ALLOCATION_START },
  ]) {
    await assert.rejects(reserveRecovery(chain, [input], { ...env, ...settings },
      new MemoryRateLimitStore(), now), TranslationRecoveryLimit);
  }
});

test("period boundaries are explicit, exclusive at the end and never renew", async () => {
  for (const time of ["2031-02-13T04:29:59Z", allocation.TRANSLATION_ALLOCATION_END, "2031-04-15T00:00:00Z"]) {
    await assert.rejects(reserveRecovery(chain, [input], { ...env, ...allocation },
      new MemoryRateLimitStore(), new Date(time)), TranslationRecoveryLimit);
  }
});

test("the spendable share survives edits and day changes, only a new non-overlapping allocation starts fresh", () => {
  const settings = { ...env, ...allocation };
  const current = readAllocation(settings, new Date(allocation.TRANSLATION_ALLOCATION_START))!;
  assert.equal(current.limit, 60_000);
  assert.deepEqual(readAllocation(settings, now), current);
  const previous = { subjectHash: current.fingerprint, count: 44_998, resetAt: new Date(current.until) };
  assert.deepEqual(planAllocation(current, 1, previous), { count: 44_999, warning: false });
  assert.deepEqual(planAllocation(current, 2, previous), { count: 45_000, warning: true });
  assert.equal(planAllocation(current, 15_002, previous).count, current.limit);
  assert.throws(() => planAllocation(current, 15_003, previous), AllocationExhausted);
  for (const edit of [
    { TRANSLATION_ALLOCATION_CENTS: "9" }, { TRANSLATION_ALLOCATION_RESERVE_CENTS: "1" },
    { TRANSLATION_ALLOCATION_START: "2031-02-14T00:00:00Z" },
    { TRANSLATION_ALLOCATION_END: "2031-04-04T00:00:00Z" },
  ]) {
    const changed = readAllocation({ ...settings, ...edit }, now)!;
    assert.throws(() => planAllocation(changed, 1, previous), TranslationRecoveryLimit);
  }
  const next = readAllocation({ ...settings, TRANSLATION_ALLOCATION_START: previous.resetAt.toISOString(),
    TRANSLATION_ALLOCATION_END: "2031-04-09T05:30:00Z" }, previous.resetAt)!;
  assert.equal(planAllocation(next, 100, previous).count, 100);
  assert.throws(() => planAllocation(current, 1, {
    subjectHash: next.fingerprint, count: 100, resetAt: new Date(next.until),
  }), TranslationRecoveryLimit);
});

test("parallel warnings use one existing operations recipient and never expose the allocation", async t => {
  const store = new MemoryRateLimitStore();
  t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", store.reserveBucket.bind(store));
  t.mock.method(console, "warn", () => {});
  const original = process.env;
  const to = "ops@example.invalid";
  process.env = { ...original, CLOUDFLARE_ACCOUNT_ID: "fixture", CLOUDFLARE_EMAIL_API_TOKEN: "fixture",
    EMAIL_FROM: "sender@example.invalid", DEEPGLOT_TRANSLATION_ALERT_EMAIL: to };
  t.after(() => { process.env = original; });
  const calls: Array<{ to: string; text: string; subject: string }> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    calls.push(JSON.parse(String(options.body)));
    return Response.json({ success: true, result: { queued: [to] } });
  });
  const current = readAllocation({ ...env, ...allocation }, now)!;
  await Promise.all(Array.from({ length: 10 }, () => warnAllocation(current, now)));
  await warnAllocation(current, new Date(+now + 86_400_000));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, to);
  assert.match(calls[0].subject, /budget warning/);
  assert.match(calls[0].text, /75%/);
  assert.doesNotMatch(JSON.stringify(calls), /2031|60000|USD|fixture/);
  const log = t.mock.method(console, "error", () => {});
  delete process.env.DEEPGLOT_TRANSLATION_ALERT_EMAIL;
  const other = readAllocation({ ...env, ...allocation, TRANSLATION_ALLOCATION_CENTS: "6" }, now)!;
  await warnAllocation(other, now);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(calls.length, 1);
});
