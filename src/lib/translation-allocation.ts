import type { Prisma } from "@prisma/client";
import { hashRateLimitSubject, PrismaRateLimitStore } from "./rate-limit";
import type { TranslationEnv } from "./translation-types";

// One durable row for the whole deployment. Never derive the row key from
// editable dates, amounts, project IDs or a rolling calendar boundary.
export const allocationId = "translation:allocation";
const scheduleScope = "translation:allocation:next";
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
};

function windowFor(from: number, until: number, share?: string, reserve?: string): Allocation {
  const limit = (cents(share) - cents(reserve)) * 10_000;
  if (from >= until || limit <= 0) throw new TranslationRecoveryLimit(3600);
  // Keep the deployed key format. Scheduling cannot change the active key.
  const fingerprint = hashRateLimitSubject(allocationId, [from, until, share, reserve].join("/"));
  return { from, until, limit, fingerprint };
}

function successor(env: TranslationEnv, first: Allocation): Allocation {
  return {
    ...windowFor(first.until, timestamp(env.TRANSLATION_ALLOCATION_NEXT_END),
      env.TRANSLATION_ALLOCATION_NEXT_CENTS, env.TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS),
    predecessor: first.fingerprint,
  };
}

export function readAllocation(env: TranslationEnv, now: Date): Allocation | null {
  const { TRANSLATION_ALLOCATION_START: start, TRANSLATION_ALLOCATION_END: end,
    TRANSLATION_ALLOCATION_CENTS: share, TRANSLATION_ALLOCATION_RESERVE_CENTS: reserve } = env;
  if ([start, end, share, reserve, env.TRANSLATION_ALLOCATION_NEXT_END, env.TRANSLATION_ALLOCATION_NEXT_CENTS,
    env.TRANSLATION_ALLOCATION_NEXT_RESERVE_CENTS].every(value => value === undefined)) return null;
  const first = windowFor(timestamp(start), timestamp(end), share, reserve);
  if (env.TRANSLATION_RECOVERY_MODE !== "regular" || env.VERCEL_ENV !== "production" ||
      !(first.from <= +now)) throw new TranslationRecoveryLimit(3600);
  if (+now < first.until) return first;
  if (!env.TRANSLATION_ALLOCATION_NEXT_END) throw new TranslationRecoveryLimit(3600);
  const second = successor(env, first);
  if (+now >= second.until) throw new TranslationRecoveryLimit(3600);
  return second;
}

export class AllocationExhausted extends TranslationRecoveryLimit {}

export function planAllocation(allocation: Allocation, cost: number,
  existing: { subjectHash: string; resetAt: Date; count: number } | null) {
  const same = existing?.subjectHash === allocation.fingerprint;
  if (allocation.predecessor && !same &&
      (existing?.subjectHash !== allocation.predecessor || +existing.resetAt !== allocation.from)) {
    throw new TranslationRecoveryLimit(3600);
  }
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

// Pin at most one successor per first window. This row authorizes no spend
// by itself, and an edited or missing schedule cannot disturb the first row.
export async function armAllocation(allocation: Allocation, env: TranslationEnv) {
  if (allocation.predecessor) return;
  const { db } = await import("@/lib/db");
  const now = new Date();
  if (+now < allocation.from || +now >= allocation.until) throw new TranslationRecoveryLimit();
  const data = [{ id: allocationId, ...allocationRow(allocation, 0) }];
  if (env.TRANSLATION_ALLOCATION_NEXT_END) {
    try {
      const next = successor(env, allocation);
      data.push({ ...scheduleKey(allocation.fingerprint, next.fingerprint), scope: scheduleScope,
        count: 0, createdAt: now, resetAt: new Date(next.until) });
    } catch (error) {
      if (!(error instanceof TranslationRecoveryLimit)) throw error;
      // A malformed successor stays disabled. Keep the current allowance.
    }
  }
  if (data.length === 1) {
    await db.rateLimitBucket.createMany({ data, skipDuplicates: true });
    return;
  }
  await db.$transaction(async tx => {
    await tx.rateLimitBucket.createMany({ data, skipDuplicates: true });
    // The insert can wait on another instance. Never backdate a late pin.
    if (Date.now() >= allocation.until) throw new TranslationRecoveryLimit();
  });
}

/** Called only inside the transaction holding the shared daily bucket lock. */
export async function chargeAllocation(tx: Prisma.TransactionClient, allocation: Allocation, cost: number) {
  const where = { id: allocationId };
  const existing = await tx.rateLimitBucket.findUniqueOrThrow({ where });
  if (allocation.predecessor) {
    const { id, subjectHash } = scheduleKey(allocation.predecessor, allocation.fingerprint);
    const pin = await tx.rateLimitBucket.findUnique({ where: { id } });
    if (pin?.subjectHash !== subjectHash || +pin.createdAt >= allocation.from) {
      throw new TranslationRecoveryLimit(3600);
    }
  }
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
