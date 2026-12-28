import test from "node:test";
import assert from "node:assert/strict";
import { monthsAfter, planAllocation, readAllocation, warnAllocation, AllocationExhausted } from "./translation-allocation";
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

const pair = {
  ...env, ...allocation,
  TRANSLATION_ALLOCATION_NEXT_END: "2031-04-04T06:00:00.010Z",
  TRANSLATION_ALLOCATION_NEXT_CENTS: "11",
  TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS: "4",
};
const boundary = Date.parse(allocation.TRANSLATION_ALLOCATION_END);
const end = Date.parse(pair.TRANSLATION_ALLOCATION_NEXT_END);

test("one explicit successor starts exactly at the exclusive end without changing the first key", () => {
  const first = readAllocation({ ...env, ...allocation }, now)!;
  assert.equal(readAllocation(pair, new Date(boundary - 1))!.fingerprint, first.fingerprint);
  const second = readAllocation(pair, new Date(boundary))!;
  assert.equal(second.from, first.until);
  assert.equal(second.until, end);
  assert.equal(second.limit, 70_000);
  assert.notEqual(second.fingerprint, first.fingerprint);
  assert.equal(readAllocation(pair, new Date(end - 1))!.fingerprint, second.fingerprint);
  assert.throws(() => readAllocation(pair, new Date(end)), TranslationRecoveryLimit);
  assert.throws(() => readAllocation(pair, new Date(end + end - boundary)), TranslationRecoveryLimit);
});

test("incomplete or invalid successor never disturbs the first allowance or enables late work", () => {
  const first = readAllocation({ ...env, ...allocation }, now)!;
  for (const edit of [
    { TRANSLATION_ALLOCATION_NEXT_CENTS: undefined }, { TRANSLATION_ALLOCATION_NEXT_END: "" },
    { TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS: "0" }, { TRANSLATION_ALLOCATION_NEXT_CENTS: "4" },
    { TRANSLATION_ALLOCATION_NEXT_END: allocation.TRANSLATION_ALLOCATION_END },
    { TRANSLATION_ALLOCATION_NEXT_END: "2031-03-13T04:30:00Z" },
    { TRANSLATION_ALLOCATION_NEXT_END: "2031-04-31T04:30:00Z" },
  ]) {
    assert.equal(readAllocation({ ...pair, ...edit }, now)!.fingerprint, first.fingerprint);
    assert.throws(() => readAllocation({ ...pair, ...edit }, new Date(boundary)), TranslationRecoveryLimit);
  }
  assert.throws(() => readAllocation({ ...env, TRANSLATION_ALLOCATION_NEXT_END: pair.TRANSLATION_ALLOCATION_NEXT_END }, now),
    TranslationRecoveryLimit);
});

const iso = (ms: number) => new Date(ms).toISOString();

test("month boundaries clamp to short months, return to the anchor day and never overlap or skip", () => {
  const sequence = (anchor: string, count: number) =>
    Array.from({ length: count }, (_, index) => iso(monthsAfter(Date.parse(anchor), index)).slice(0, 10));
  assert.deepEqual(sequence("2031-12-31T00:00:00Z", 5),
    ["2031-12-31", "2032-01-31", "2032-02-29", "2032-03-31", "2032-04-30"]);
  assert.deepEqual(sequence("2030-12-30T00:00:00Z", 4), ["2030-12-30", "2031-01-30", "2031-02-28", "2031-03-30"]);
  assert.deepEqual(sequence("2031-01-29T00:00:00Z", 3), ["2031-01-29", "2031-02-28", "2031-03-29"]);
  assert.equal(iso(monthsAfter(Date.parse("2031-01-31T23:59:59.999Z"), 1)), "2031-02-28T23:59:59.999Z");
  assert.equal(iso(monthsAfter(Date.parse("2096-01-31T00:00:00Z"), 49)), "2100-02-28T00:00:00.000Z");
  for (const day of [1, 12, 28, 29, 30, 31]) {
    const settings = { ...pair, TRANSLATION_ALLOCATION_RENEW: "monthly",
      TRANSLATION_ALLOCATION_NEXT_END: `2031-05-${String(day).padStart(2, "0")}T06:00:00Z` };
    let from = Date.parse(settings.TRANSLATION_ALLOCATION_NEXT_END);
    const seen = new Set<string>();
    for (let month = 0; month < 60; month++) {
      const current = readAllocation(settings, new Date(from))!;
      assert.equal(current.from, from);
      assert.equal(current.limit, 70_000);
      assert.equal(readAllocation(settings, new Date(current.until - 1))!.fingerprint, current.fingerprint);
      seen.add(current.fingerprint);
      from = current.until;
    }
    assert.equal(seen.size, 60);
  }
});

test("renewal leaves the deployed keys of both explicit windows unchanged", () => {
  // Computed with the implementation deployed before renewal existed.
  const deployed = ["2e9e8eeac7b74243cc60dcc53c2aee3ccfff2379b5e8d6b064791d9990b5e1f5",
    "8e97bd9eccce4bbc33783c5bb6227e879cae6a8f72f21e9ebfe021ab8df81971"];
  for (const mode of [undefined, "monthly", "off", "yes"]) {
    const settings = { ...pair, TRANSLATION_ALLOCATION_RENEW: mode };
    assert.deepEqual([now, new Date(boundary)].map(at => readAllocation(settings, at)!.fingerprint), deployed);
  }
});

test("only an exact renewal setting on complete amounts continues after the last explicit end", () => {
  const renewing = { ...pair, TRANSLATION_ALLOCATION_RENEW: "monthly" };
  assert.equal(readAllocation(renewing, new Date(end))!.from, end);
  for (const edit of [
    { TRANSLATION_ALLOCATION_RENEW: undefined }, { TRANSLATION_ALLOCATION_RENEW: "" },
    { TRANSLATION_ALLOCATION_RENEW: "Monthly" }, { TRANSLATION_ALLOCATION_RENEW: "true" },
    { TRANSLATION_ALLOCATION_NEXT_END: undefined }, { TRANSLATION_ALLOCATION_NEXT_CENTS: undefined },
    { TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS: "11" }, { TRANSLATION_ALLOCATION_CENTS: undefined },
    { TRANSLATION_RECOVERY_MODE: "off" }, { VERCEL_ENV: "preview" },
  ]) {
    assert.throws(() => readAllocation({ ...renewing, ...edit }, new Date(end)), TranslationRecoveryLimit);
  }
  assert.throws(() => readAllocation({ ...env, TRANSLATION_ALLOCATION_RENEW: "monthly" }, now), TranslationRecoveryLimit);
  const single = readAllocation({ ...env, ...allocation, TRANSLATION_ALLOCATION_RENEW: "monthly" }, new Date(boundary))!;
  assert.equal(single.limit, 60_000);
  assert.equal(iso(single.until), "2031-04-16T05:30:00.000Z");
});

test("switched-off renewal finishes an open window but never opens one", () => {
  const settings = { ...pair, TRANSLATION_ALLOCATION_RENEW: "monthly" };
  const open = readAllocation(settings, new Date(end))!;
  const closing = readAllocation({ ...settings, TRANSLATION_ALLOCATION_RENEW: "off" }, new Date(end))!;
  assert.equal(closing.fingerprint, open.fingerprint);
  const row = { subjectHash: open.fingerprint, count: 69_990, resetAt: new Date(open.until) };
  assert.equal(planAllocation(closing, 10, row).count, 70_000);
  assert.throws(() => planAllocation(closing, 11, row), AllocationExhausted);
  assert.throws(() => planAllocation(closing, 1, { ...row, subjectHash: "earlier", resetAt: new Date(end) }),
    TranslationRecoveryLimit);
});
