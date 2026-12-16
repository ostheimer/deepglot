import { conservativeInputUnits } from "./ai-budget-math";
import { hashRateLimitSubject, PrismaRateLimitStore, type RateLimitStore } from "./rate-limit";
import {
  approvedRecoveryProvider,
  type TranslationProviderConfig,
} from "./translation-config";
import type { TranslateTextsInput, TranslationEnv } from "./translation-types";
import {
  AllocationExhausted, allocationId, armAllocation, chargeAllocation,
  readAllocation, TranslationRecoveryLimit, warnAllocation,
} from "./translation-allocation";
export { TranslationRecoveryLimit };

const store = new PrismaRateLimitStore();
const minute = 60_000;
const day = 1440 * minute;
const outputLimit = 4096;

function bucket(scope: string, now: Date, duration: number, subject = "global") {
  return { scope, subjectHash: hashRateLimitSubject(scope, subject),
    now, resetAt: new Date(now.getTime() + duration), cost: 1 };
}

export class TranslationRecoveryOversize extends TranslationRecoveryLimit {}

/** Bind every queued dispatch to the allowance that actually paid for it. */
export async function reserveDispatch(
  chain: TranslationProviderConfig[], inputs: TranslateTextsInput[], env: TranslationEnv,
) {
  const now = new Date();
  const fingerprint = readAllocation(env, now)?.fingerprint;
  const limit = await reserveRecovery(chain, inputs, env, store, now);
  return {
    limit,
    assertCurrent() {
      if (readAllocation(env, new Date())?.fingerprint !== fingerprint) {
        throw new TranslationRecoveryLimit();
      }
    },
  };
}

export type DispatchReservation = Awaited<ReturnType<typeof reserveDispatch>>;

/**
 * Book all initial chunks and eligible fallback hops before dispatch.
 * The trial never starts extra isolation waves. Never refund uncertain calls.
 * Tenant spend approval is still required independently when enabled.
 */
export async function reserveRecovery(
  chain: TranslationProviderConfig[], inputs: TranslateTextsInput[], env: TranslationEnv,
  counters: RateLimitStore = store, now = new Date(),
) {
  // Expiry alone never enables daily spending. A separate deployment must
  // select regular operation and supply an independently authorized ceiling.
  const mode = env.TRANSLATION_RECOVERY_MODE || "trial";
  const regular = mode === "regular";
  const perMinute = Number(regular
    ? env.TRANSLATION_REGULAR_PER_MINUTE || "7"
    : env.TRANSLATION_RECOVERY_PER_MINUTE || "5");
  const cents = Number(regular ? env.TRANSLATION_REGULAR_DAILY_CENTS : env.TRANSLATION_RECOVERY_CENTS);
  const until = Date.parse(env.TRANSLATION_RECOVERY_UNTIL ?? "");
  const remaining = until - now.getTime();
  const validMode = regular
    ? env.VERCEL_ENV === "production" && !env.TRANSLATION_RECOVERY_CENTS && !env.TRANSLATION_RECOVERY_UNTIL
    : mode === "trial" && Number.isFinite(remaining) && remaining > 0 && remaining <= 60 * minute;
  if (!validMode || !chain.length || !inputs.length ||
      !chain.every(config => approvedRecoveryProvider(config, env)) ||
      !Number.isInteger(perMinute) || perMinute < 1 || perMinute > (regular ? 14 : 5) ||
      !Number.isInteger(cents) || cents < 1 || cents > (regular ? 2000 : 100)) {
    throw new TranslationRecoveryLimit();
  }
  const allocation = readAllocation(env, now);
  if (allocation) {
    try {
      await armAllocation(allocation, env);
    } catch {
      throw new TranslationRecoveryLimit();
    }
  }
  const attempts = inputs.length * chain.length;
  // Retain the trial ceiling. Regular operation reserves each allowed
  // adapter at its reviewed maximum rate, including Luna cache writes,
  // full output and prompt overhead. Never discount unconfirmed receipts.
  const micros = inputs.reduce((sum, input) => {
    const inputLimit = conservativeInputUnits(input, "TOKEN");
    if (inputLimit > 32_000) throw new TranslationRecoveryOversize();
    return sum + chain.reduce((cost, config) =>
      cost + (regular && config.provider === "openai"
        ? Math.ceil(inputLimit * 0.125 + outputLimit * 0.5)
        : Math.ceil(inputLimit * 0.25 + outputLimit * 1.5)), 0);
  }, 0);
  if (attempts > perMinute || micros > cents * 10_000) throw new TranslationRecoveryOversize();
  async function bookFunds(ledger: RateLimitStore) {
    if (!regular) {
      // A grant can span a global bucket reset. Its independent counter
      // must not refill at that boundary, even during overlapping deployments.
      const grant = await ledger.reserveBucket({
        ...bucket("translation:restart:grant", now, remaining, String(until)),
        cost: micros, limit: cents * 10_000,
      });
      if (!grant.reserved) throw new TranslationRecoveryLimit(3600);
    }
    // Same database key in both modes. A redeploy or promotion cannot
    // erase reservations already made in this fixed 24-hour window.
    const funds = await ledger.reserveBucket({
      ...bucket("translation:restart:micros", now, day), cost: micros, limit: cents * 10_000,
    });
    if (!funds.reserved) throw new TranslationRecoveryLimit(3600);
  }
  try {
    let warning = false;
    const pace = await counters.reserveBucket({
      ...bucket("translation:restart:minute", now, minute), cost: attempts, limit: perMinute,
    }, async tx => {
      await bookFunds(new PrismaRateLimitStore(tx));
      // Check under the same locks even on deployments without settings.
      // Any denied companion rolls back the minute and all money counters.
      if (allocation) warning = await chargeAllocation(tx, allocation, micros);
      else if (await tx.rateLimitBucket.findUnique({ where: { id: allocationId }, select: { id: true } })) {
        throw new TranslationRecoveryLimit(3600);
      }
    });
    if (!pace.reserved) throw new TranslationRecoveryLimit(60);
    if (!pace.grouped) {
      // In-memory stores have no shared transaction or durable allocation.
      if (allocation) throw new TranslationRecoveryLimit();
      await bookFunds(counters);
    }
    if (allocation && warning) await warnAllocation(allocation, now);
  } catch (error) {
    if (allocation && error instanceof AllocationExhausted) await warnAllocation(allocation, now);
    if (error instanceof TranslationRecoveryLimit) throw error;
    throw new TranslationRecoveryLimit();
  }
  return outputLimit;
}

/** One incident per failed request, regardless of parallel chunks or retries. */
export async function recordTranslationFailure(
  notify: () => Promise<boolean>, counters: RateLimitStore = store, now = new Date(),
) {
  try {
    const failures = await counters.consumeBucket(bucket("translation:errors", now, 5 * minute));
    if (failures.count < 5) return;
    const claim = await counters.reserveBucket({
      ...bucket("translation:alert", now, 60 * minute), limit: 1,
    });
    if (!claim.reserved) return;
    console.error("[translation] incident: repeated translation failures");
    if (await notify()) return;
  } catch {
    // A broken notification path must not mask the translation error.
  }
  console.error("[translation] incident notification unavailable");
}
