import { conservativeInputUnits } from "./ai-budget-math";
import { hashRateLimitSubject, PrismaRateLimitStore, type RateLimitStore } from "./rate-limit";
import {
  approvedRecoveryProvider,
  type TranslationProviderConfig,
} from "./translation-config";
import type { TranslateTextsInput, TranslationEnv } from "./translation-types";

export class TranslationRecoveryLimit extends Error {
  constructor(readonly retryAfter = 300) {
    super("Translation recovery paused.");
  }
}

const store = new PrismaRateLimitStore();
const minute = 60_000;
const day = 1440 * minute;
const outputLimit = 4096;

function bucket(scope: string, now: Date, duration: number, subject = "global") {
  return { scope, subjectHash: hashRateLimitSubject(scope, subject),
    now, resetAt: new Date(now.getTime() + duration), cost: 1 };
}

export class TranslationRecoveryOversize extends TranslationRecoveryLimit {}

/**
 * Book all initial chunks and eligible fallback hops before dispatch.
 * The trial never starts extra isolation waves. Never refund uncertain calls.
 * Tenant spend approval is still required independently when enabled.
 */
export async function reserveRecovery(
  chain: TranslationProviderConfig[], inputs: TranslateTextsInput[], env: TranslationEnv,
  counters: RateLimitStore = store, now = new Date(),
) {
  const perMinute = Number(env.TRANSLATION_RECOVERY_PER_MINUTE || "5");
  const cents = Number(env.TRANSLATION_RECOVERY_CENTS);
  const until = Date.parse(env.TRANSLATION_RECOVERY_UNTIL ?? "");
  const remaining = until - now.getTime();
  if (!chain.length || !inputs.length || !chain.every(config => approvedRecoveryProvider(config, env)) ||
      !Number.isInteger(perMinute) || perMinute < 1 || perMinute > 5 ||
      !Number.isInteger(cents) || cents < 1 || cents > 100 ||
      !Number.isFinite(remaining) || remaining <= 0 || remaining > day) {
    throw new TranslationRecoveryLimit();
  }
  const attempts = inputs.length * chain.length;
  // USD 0.25/1.50 per million for BOTH adapters, including prompt overhead
  // and maximum output. Reject oversized batches before charging any chunk.
  const micros = inputs.reduce((sum, input) => {
    const inputLimit = conservativeInputUnits(input, "TOKEN");
    if (inputLimit > 32_000) throw new TranslationRecoveryOversize();
    return sum + Math.ceil(inputLimit * 0.25 + outputLimit * 1.5) * chain.length;
  }, 0);
  if (attempts > perMinute || micros > cents * 10_000) throw new TranslationRecoveryOversize();
  try {
    const pace = await counters.reserveBucket({
      ...bucket("translation:restart:minute", now, minute), cost: attempts, limit: perMinute,
    });
    if (!pace.reserved) throw new TranslationRecoveryLimit(60);
    // A grant can span a global bucket reset. Its independent counter
    // must not refill at that boundary, even during overlapping deployments.
    const grant = await counters.reserveBucket({
      ...bucket("translation:restart:grant", now, remaining, String(until)),
      cost: micros, limit: cents * 10_000,
    });
    if (!grant.reserved) throw new TranslationRecoveryLimit(3600);
    const funds = await counters.reserveBucket({
      ...bucket("translation:restart:micros", now, day), cost: micros, limit: cents * 10_000,
    });
    if (!funds.reserved) throw new TranslationRecoveryLimit(3600);
  } catch (error) {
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
