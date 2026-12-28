import type { Prisma } from "@prisma/client";
import { hashRateLimitSubject, PrismaRateLimitStore } from "./rate-limit";
import type { TranslationEnv } from "./translation-types";

// One durable row for the whole deployment. Never derive the row key from
// editable dates, amounts, project IDs or a rolling calendar boundary.
export const allocationId = "translation:allocation";
const scheduleScope = "translation:allocation:next";
const renewalScope = "translation:allocation:renewal";
const warningScope = "translation:allocation:warning";

export class TranslationRecoveryLimit extends Error {
  constructor(readonly retryAfter = 300) {
    super("Translation recovery paused.");
  }
}

function timestamp(value?: string) {
  const ms = Date.parse(value ?? "");
  if (!Number.isFinite(ms) || !value ||
      new Date(ms).toISOString() !== value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) {
    throw new TranslationRecoveryLimit();
  }
  return ms;
}

function cents(value?: string) {
  if (!value || !/^[1-9]\d{0,5}$/.test(value) || Number(value) > 214748) {
    throw new TranslationRecoveryLimit();
  }
  return Number(value);
}

type Allocation = {
  from: number; until: number; limit: number; fingerprint: string; predecessor?: string;
  /** Policy key of the pinned monthly renewal that authorizes this window. */
  renewal?: string;
  /** Renewal is switched off: finish this window if it is already open, never open it. */
  closing?: boolean;
};

function windowFor(from: number, until: number, share?: string, reserve?: string): Allocation {
  const limit = (cents(share) - cents(reserve)) * 10_000;
  if (from >= until || limit <= 0) throw new TranslationRecoveryLimit(3600);
  // Keep the deployed key format. Scheduling cannot change the active key.
  const fingerprint = hashRateLimitSubject(allocationId, [from, until, share, reserve].join("/"));
  return { from, until, limit, fingerprint };
}

function firstWindow(env: TranslationEnv) {
  return windowFor(timestamp(env.TRANSLATION_ALLOCATION_START), timestamp(env.TRANSLATION_ALLOCATION_END),
    env.TRANSLATION_ALLOCATION_CENTS, env.TRANSLATION_ALLOCATION_RESERVE_CENTS);
}

function successor(env: TranslationEnv, first: Allocation): Allocation {
  return {
    ...windowFor(first.until, timestamp(env.TRANSLATION_ALLOCATION_NEXT_END),
      env.TRANSLATION_ALLOCATION_NEXT_CENTS, env.TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS),
    predecessor: first.fingerprint,
  };
}

/** Calendar months after the anchor, clamped to the last day of a shorter month (UTC). */
export function monthsAfter(anchor: number, months: number) {
  const date = new Date(anchor);
  const day = date.getUTCDate();
  // Always count from the anchor. Chaining clamped dates would drift from the 31st to the 28th.
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return +date;
}

/**
 * Monthly renewal repeats the amounts of the last explicit window, counted
 * from its exclusive end. There is no separate amount that could raise it.
 */
function renewalPolicy(env: TranslationEnv) {
  const first = firstWindow(env);
  // A partial successor is a mistake. Never renew the older amounts instead.
  const scheduled = [env.TRANSLATION_ALLOCATION_NEXT_END, env.TRANSLATION_ALLOCATION_NEXT_CENTS,
    env.TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS].some(value => value !== undefined);
  const anchor = scheduled ? successor(env, first).until : first.until;
  const share = scheduled ? env.TRANSLATION_ALLOCATION_NEXT_CENTS : env.TRANSLATION_ALLOCATION_CENTS;
  const reserve = scheduled ? env.TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS : env.TRANSLATION_ALLOCATION_RESERVE_CENTS;
  return { anchor, share, reserve, key: hashRateLimitSubject(renewalScope, [anchor, share, reserve].join("/")) };
}

function renewedWindow(env: TranslationEnv, now: number): Allocation {
  const mode = env.TRANSLATION_ALLOCATION_RENEW;
  if (mode !== "monthly" && mode !== "off") throw new TranslationRecoveryLimit(3600);
  const { anchor, share, reserve, key } = renewalPolicy(env);
  if (now < anchor) throw new TranslationRecoveryLimit(3600);
  const start = new Date(anchor);
  const today = new Date(now);
  let index = (today.getUTCFullYear() - start.getUTCFullYear()) * 12 + today.getUTCMonth() - start.getUTCMonth();
  if (monthsAfter(anchor, index) > now) index--;
  // Only the window containing this instant exists. Idle months grant nothing.
  return { ...windowFor(monthsAfter(anchor, index), monthsAfter(anchor, index + 1), share, reserve),
    renewal: key, closing: mode === "off" };
}

const settingNames = ["START", "END", "CENTS", "RESERVE_CENTS", "NEXT_END", "NEXT_CENTS",
  "NEXT_RESERVE_CENTS", "RENEW"].map(name => `TRANSLATION_ALLOCATION_${name}`);

function hasSettings(env: TranslationEnv) {
  return settingNames.some(name => env[name] !== undefined);
}

function windowAt(env: TranslationEnv, now: number): Allocation {
  const first = firstWindow(env);
  if (now < first.from) throw new TranslationRecoveryLimit(3600);
  if (now < first.until) return first;
  if (env.TRANSLATION_ALLOCATION_NEXT_END) {
    const second = successor(env, first);
    if (now < second.until) return second;
  }
  return renewedWindow(env, now);
}

export function readAllocation(env: TranslationEnv, now: Date): Allocation | null {
  if (!hasSettings(env)) return null;
  const allocation = windowAt(env, +now);
  if (env.TRANSLATION_RECOVERY_MODE !== "regular" || env.VERCEL_ENV !== "production") {
    throw new TranslationRecoveryLimit(3600);
  }
  return allocation;
}

export class AllocationExhausted extends TranslationRecoveryLimit {}

export function planAllocation(allocation: Allocation, cost: number,
  existing: { subjectHash: string; resetAt: Date; count: number } | null) {
  const same = existing?.subjectHash === allocation.fingerprint;
  if (allocation.predecessor && !same &&
      (existing?.subjectHash !== allocation.predecessor || +existing.resetAt !== allocation.from)) {
    throw new TranslationRecoveryLimit(3600);
  }
  if (allocation.closing && !same) throw new TranslationRecoveryLimit(3600);
  if (existing && !same && allocation.from < +existing.resetAt) {
    // Includes edited dates, amount changes, overlapping and stale deployments.
    throw new TranslationRecoveryLimit(3600);
  }
  const count = (same ? existing.count : 0) + cost;
  if (count > allocation.limit) throw new AllocationExhausted(3600);
  return { count, warning: count * 4 >= allocation.limit * 3 };
}

function allocationRow(allocation: Allocation, count: number) {
  return { scope: allocationId, subjectHash: allocation.fingerprint, count,
    createdAt: new Date(allocation.from), resetAt: new Date(allocation.until) };
}

function scheduleKey(first: string, second: string) {
  return {
    id: hashRateLimitSubject(scheduleScope, first),
    subjectHash: hashRateLimitSubject(scheduleScope, first + "/" + second),
  };
}

// Pin at most one successor per first window, and one row per renewal policy.
// These rows authorize no spend by themselves, and an edited or missing
// schedule cannot disturb the active row.
function schedulePins(allocation: Allocation, env: TranslationEnv, now: Date) {
  const pins = [];
  if (!allocation.predecessor && !allocation.renewal && env.TRANSLATION_ALLOCATION_NEXT_END) {
    try {
      const next = successor(env, allocation);
      pins.push({ ...scheduleKey(allocation.fingerprint, next.fingerprint), scope: scheduleScope,
        count: 0, createdAt: now, resetAt: new Date(next.until) });
    } catch (error) {
      if (!(error instanceof TranslationRecoveryLimit)) throw error;
      // A malformed successor stays disabled. Keep the current allowance.
    }
  }
  if (env.TRANSLATION_ALLOCATION_RENEW === "monthly") {
    try {
      const { anchor, key } = renewalPolicy(env);
      pins.push({ id: hashRateLimitSubject(renewalScope, key), scope: renewalScope, subjectHash: key,
        count: 0, createdAt: now, resetAt: new Date(anchor) });
    } catch (error) {
      if (!(error instanceof TranslationRecoveryLimit)) throw error;
    }
  }
  return pins;
}

/** Record schedules. Only an admission may also create the row that holds spend. */
export async function armAllocation(allocation: Allocation, env: TranslationEnv, admission = true) {
  const { db } = await import("@/lib/db");
  const now = new Date();
  if (+now < allocation.from || +now >= allocation.until) throw new TranslationRecoveryLimit();
  const data = schedulePins(allocation, env, now);
  // Later windows need the history of the first. A lost row is never recreated for them.
  if (admission && !allocation.predecessor && !allocation.renewal) {
    data.unshift({ id: allocationId, ...allocationRow(allocation, 0) });
  }
  if (!data.length) return;
  await db.$transaction(async tx => {
    await tx.rateLimitBucket.createMany({ data, skipDuplicates: true });
    // The insert can wait on another instance. Never backdate a late pin.
    if (Date.now() >= allocation.until) throw new TranslationRecoveryLimit();
  });
}

/** The pin must predate the window. Late or edited settings cannot open a running one. */
async function isPinned(tx: Prisma.TransactionClient, allocation: Allocation) {
  let key;
  if (allocation.predecessor) key = scheduleKey(allocation.predecessor, allocation.fingerprint);
  else if (allocation.renewal) {
    key = { id: hashRateLimitSubject(renewalScope, allocation.renewal), subjectHash: allocation.renewal };
  } else return true;
  const pin = await tx.rateLimitBucket.findUnique({ where: { id: key.id } });
  return pin?.subjectHash === key.subjectHash && +pin.createdAt < allocation.from;
}

/** Called only inside the transaction holding the shared daily bucket lock. */
export async function chargeAllocation(tx: Prisma.TransactionClient, allocation: Allocation, cost: number) {
  const where = { id: allocationId };
  const existing = await tx.rateLimitBucket.findUniqueOrThrow({ where });
  if (!await isPinned(tx, allocation)) throw new TranslationRecoveryLimit(3600);
  // An admission can wait for another instance across the boundary.
  const now = Date.now();
  if (now < allocation.from || now >= allocation.until) throw new TranslationRecoveryLimit();
  const { count, warning } = planAllocation(allocation, cost, existing);
  await tx.rateLimitBucket.update({ where, data: allocationRow(allocation, count) });
  return warning;
}

/** Claim outside the money transaction, never hold a DB lock during mail delivery. */
export async function warnAllocation(allocation: Allocation, now: Date) {
  try {
    const claim = await new PrismaRateLimitStore().reserveBucket({
      scope: warningScope, subjectHash: hashRateLimitSubject(warningScope, allocation.fingerprint),
      now, resetAt: new Date(allocation.until), cost: 1, limit: 1,
    });
    if (!claim.reserved) return;
    console.warn("[translation] allocation approaching exhaustion");
    const { sendTranslationAllocationAlert } = await import("./email");
    if (await sendTranslationAllocationAlert()) return;
  } catch {
    // A notification failure cannot increase headroom or cancel an admission.
  }
  console.error("[translation] allocation notification unavailable");
}

export const EXPIRY_NOTICE_MS = 21 * 86_400_000;
const expiryScope = "translation:allocation:expiry";
const expiryLease = 3_600_000;
// A delivered notice keeps its row for good. reserveBucket reopens expired rows only.
const delivered = new Date("9999-12-31T00:00:00Z");

/**
 * When new translations stop for lack of a recorded follow-up. Zero means the
 * settings authorize nothing now. With `resumes`, the renewal was recorded too
 * late for the running month and opens the next one. Null means renewing.
 */
async function allowanceEnd(tx: Prisma.TransactionClient, env: TranslationEnv, now: number,
  row: { subjectHash: string; resetAt: Date } | null): Promise<{ end: number; resumes?: number } | null> {
  let first: Allocation;
  try {
    first = firstWindow(env);
  } catch {
    return { end: 0 };
  }
  let current: Allocation | undefined;
  try {
    current = windowAt(env, now);
  } catch {
    // Before the first window, or after the last one without a renewal.
  }
  // Edited settings block the window that is already recorded.
  if (current && row && row.subjectHash !== current.fingerprint && current.from < +row.resetAt) return { end: 0 };
  if (!row && now >= first.until) return { end: first.until };
  let end = first.until;
  try {
    if (env.TRANSLATION_ALLOCATION_NEXT_END) {
      const second = successor(env, first);
      if (now < second.until && !await isPinned(tx, second)) return { end };
      // The successor also needs a booking in the first window, see planAllocation.
      if (now < second.until && row?.subjectHash !== first.fingerprint &&
          row?.subjectHash !== second.fingerprint) return { end };
      end = second.until;
    }
    if (current?.closing && row?.subjectHash === current.fingerprint) return { end: current.until };
    if (env.TRANSLATION_ALLOCATION_RENEW !== "monthly") return { end };
    const { key } = renewalPolicy(env);
    const pin = await tx.rateLimitBucket.findUnique({ where: { id: hashRateLimitSubject(renewalScope, key) } });
    if (!pin) return { end };
    return current?.renewal && +pin.createdAt >= current.from ? { end: 0, resumes: current.until } : null;
  } catch (error) {
    if (!(error instanceof TranslationRecoveryLimit)) throw error;
    return { end };
  }
}

export type AllowanceStatus = "inactive" | "renewing" | "waiting" | "scheduled" | "notified" | "notice-pending" | "notice-failed";

/**
 * Daily check, independent of translation traffic. It records valid schedules
 * for an allowance in use and sends one notice before an end without renewal.
 */
export async function superviseAllowance(env: TranslationEnv = process.env, now = new Date()): Promise<AllowanceStatus> {
  if (env.VERCEL_ENV !== "production") return "inactive";
  const { db } = await import("@/lib/db");
  const row = await db.rateLimitBucket.findUnique({ where: { id: allocationId } });
  if (!row && !hasSettings(env)) return "inactive";
  if (row) {
    try {
      const allocation = readAllocation(env, now);
      if (allocation) await armAllocation(allocation, env, false);
    } catch (error) {
      // Paused or invalid settings record nothing. The end below reflects that.
      if (!(error instanceof TranslationRecoveryLimit)) throw error;
    }
  }
  const outlook = await allowanceEnd(db, env, +now, row);
  if (!outlook) return "renewing";
  const { end, resumes } = outlook;
  const stopped = end <= +now;
  if (!stopped && end - +now > EXPIRY_NOTICE_MS) return "scheduled";
  const done = resumes ? "waiting" : "notified";
  // The recorded window names the period if settings were lost.
  const period = resumes ?? Math.max(end, row ? +row.resetAt : 0);
  // A stop in the middle of a period must neither use up nor be hidden by the
  // notice about its end. Each kind is sent once per period.
  const subject = (kind: string) => hashRateLimitSubject(expiryScope, `${kind}/${period}`);
  if (stopped && period <= +now) {
    const announced = await db.rateLimitBucket.findUnique({
      where: { scope_subjectHash: { scope: expiryScope, subjectHash: subject("ending") } } });
    if (announced && +announced.resetAt === +delivered) return done;
  }
  const subjectHash = subject(stopped ? "stopped" : "ending");
  // The lease keeps parallel runs apart and lets the next daily run retry.
  const claim = await new PrismaRateLimitStore().reserveBucket({
    scope: expiryScope, subjectHash, now, resetAt: new Date(+now + expiryLease), cost: 1, limit: 1,
  });
  if (!claim.reserved) return +claim.bucket.resetAt === +delivered ? done : "notice-pending";
  try {
    const { sendTranslationAllowanceEndAlert } = await import("./email");
    if (await sendTranslationAllowanceEndAlert(stopped ? null : new Date(end), resumes ? new Date(resumes) : null)) {
      await db.rateLimitBucket.update({
        where: { scope_subjectHash: { scope: expiryScope, subjectHash } }, data: { resetAt: delivered },
      });
      return done;
    }
  } catch {
    // Unknown outcomes count as failures. A rare duplicate beats a silent stop.
  }
  console.error("[translation] allowance end notification failed, retrying on the next run");
  return "notice-failed";
}
