import type { Prisma } from "@prisma/client";
import { hashRateLimitSubject, PrismaRateLimitStore } from "./rate-limit";
import type { TranslationEnv } from "./translation-types";

// One durable row for the whole deployment. Never derive the row key from
// editable dates, amounts, project IDs or a rolling calendar boundary.
export const allocationId = "translation:allocation";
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

/** A bridge and a billing allocation have the same non-renewing semantics. */
export function readAllocation(env: TranslationEnv, now: Date) {
  const { TRANSLATION_ALLOCATION_START: start, TRANSLATION_ALLOCATION_END: end,
    TRANSLATION_ALLOCATION_CENTS: share, TRANSLATION_ALLOCATION_RESERVE_CENTS: reserve } = env;
  if ([start, end, share, reserve].every(value => value === undefined)) return null;
  const from = timestamp(start);
  const until = timestamp(end);
  const limit = (cents(share) - cents(reserve)) * 10_000;
  if (env.TRANSLATION_RECOVERY_MODE !== "regular" || env.VERCEL_ENV !== "production" ||
      !(from <= +now && +now < until) || limit <= 0) throw new TranslationRecoveryLimit(3600);
  const fingerprint = hashRateLimitSubject(allocationId, [from, until, share, reserve].join("/"));
  return { from, until, limit, fingerprint };
}

type Allocation = NonNullable<ReturnType<typeof readAllocation>>;
export class AllocationExhausted extends TranslationRecoveryLimit {}

export function planAllocation(allocation: Allocation, cost: number,
  existing: { subjectHash: string; resetAt: Date; count: number } | null) {
  const same = existing?.subjectHash === allocation.fingerprint;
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

// Persist first activation independently of spend. Even if the first request
// cannot fit, stale deployments must not revert to daily-only admission.
export async function armAllocation(allocation: Allocation) {
  const { db } = await import("@/lib/db");
  await db.rateLimitBucket.createMany({
    data: [{ id: allocationId, ...allocationRow(allocation, 0) }], skipDuplicates: true,
  });
}

/** Called only inside the transaction holding the shared daily bucket lock. */
export async function chargeAllocation(tx: Prisma.TransactionClient, allocation: Allocation, cost: number) {
  const where = { id: allocationId };
  const existing = await tx.rateLimitBucket.findUniqueOrThrow({ where });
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
