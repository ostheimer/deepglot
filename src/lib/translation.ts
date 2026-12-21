import { AiBudgetError } from "@/lib/ai-budget-math";
import { unexpectedTranslationScript } from "@/lib/translation-script";
import { translateWithDeepL } from "@/lib/deepl";
import { translateWithGemini } from "@/lib/gemini";
import { reserveDispatch, TranslationRecoveryLimit, type DispatchReservation } from "./translation-recovery";
import { OpenAIHttpError, translateWithOpenAICompatible } from "@/lib/openai";
import { readAllocation } from "./translation-allocation";
import {
  approvedRecoveryProvider,
  buildFallbackProviderChain,
  needsRecovery,
  resolveTranslationProviderConfig,
  validateTranslationProviderConfig,
  type TranslationProviderConfig,
  type TranslationSettingsLike,
} from "@/lib/translation-config";
import {
  TranslationProviderCountMismatchError,
  TranslationProviderResponseError,
  providerAbortSignal,
  resolveProviderTimeoutMs,
  type TranslateTextsInput,
  type TranslationEnv,
  type TranslationProviderName,
  type TranslationResult,
} from "@/lib/translation-types";
import {
  inspectPostgresText,
  reportPostgresTextRejection,
} from "@/lib/postgres-text";
export { countWords } from "@/lib/translation-types";
export {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  resolveProviderTimeoutMs,
} from "@/lib/translation-types";

function translateWithMock({
  texts,
  sourceLang,
  targetLang,
}: TranslateTextsInput): TranslationResult[] {
  return texts.map((text) => {
    if (!text.trim() || sourceLang.toLowerCase() === targetLang.toLowerCase()) {
      return {
        detectedSourceLanguage: sourceLang.toUpperCase(),
        text,
      };
    }

    return {
      detectedSourceLanguage: sourceLang.toUpperCase(),
      text: `[${targetLang.toLowerCase()}] ${text}`,
    };
  });
}

export function resolveTranslationProvider(
  env: TranslationEnv = process.env,
  settings?: TranslationSettingsLike | null
): TranslationProviderName {
  return resolveTranslationProviderConfig({ settings, env }).provider;
}

async function translateWithProvider(
  input: TranslateTextsInput,
  env: TranslationEnv,
  config: TranslationProviderConfig,
  requestSignal: AbortSignal,
  reservation?: DispatchReservation,
  onDispatch?: () => void,
): Promise<TranslationResult[]> {
  // Queued chunks, workspace calls and repairs can outlive their admission.
  if (reservation) reservation.assertCurrent();
  else if (needsRecovery(config, env) && readAllocation(env, new Date())) throw new TranslationRecoveryLimit();
  // Per attempt, not per chain: a slow primary must not eat the fallback's
  // budget before it has even been tried.
  const signal = AbortSignal.any([providerAbortSignal(env), requestSignal]);

  // Only a call admitted by the last period check can consume a tenant
  // hold or count toward the evidence for freshly translated results.
  onDispatch?.();
  switch (config.provider) {
    case "openai":
    case "openrouter":
    case "ollama":
    case "openai-compatible":
      return translateWithOpenAICompatible(input, config, signal);
    case "gemini":
      return translateWithGemini(input, config, signal);
    case "deepl":
      validateTranslationProviderConfig(config);
      return translateWithDeepL(input, { ...env, DEEPL_API_KEY: config.apiKey }, signal, config.onUsage);
    case "mock":
      config.onUsage?.({ inputUnits: 0, outputUnits: 0 });
      return translateWithMock(input);
    default:
      throw new Error(`Provider '${config.provider}' is not supported.`);
  }
}

/** One configured provider attempt for an explicitly requested workspace rewrite. */
export async function translateWorkspaceSuggestionOnce(
  input: TranslateTextsInput,
  config: TranslationProviderConfig,
  env: TranslationEnv = process.env,
  reservation?: DispatchReservation,
) {
  if (!input.workspaceRewrite || input.texts.length !== 1 || config.provider === "deepl")
    throw new Error("Unsupported workspace rewrite request.");
  validateTranslationProviderConfig(config);
  const results = await translateWithProvider(input, env, config, providerAbortSignal(env), reservation);
  if (results.length !== 1 || !results[0]?.text)
    throw new TranslationProviderResponseError("Workspace provider returned no single suggestion.");
  return results[0];
}

/**
 * Errors the fallback wrapper treats as "try the next provider": invalid
 * provider response contracts, quota / rate-limit responses, gateway/timeout
 * errors and catch-all 5xx server errors. Auth failures, local configuration
 * errors and other 4xx codes are surfaced unchanged so the operator can see
 * the real misconfiguration.
 */
const RETRYABLE_TRANSPORT_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

function isProviderFailoverError(error: unknown): boolean {
  if (error instanceof OpenAIHttpError) {
    return error.missingModel || error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof TranslationProviderResponseError) return true;
  if (!(error instanceof Error)) return false;

  if (error.name === "AbortError" || error.name === "TimeoutError") {
    return true;
  }

  let cause: unknown = (error as Error & { cause?: unknown }).cause;
  for (let depth = 0; cause && depth < 3; depth += 1) {
    if (typeof cause !== "object") break;

    const code = (cause as { code?: unknown }).code;
    if (
      typeof code === "string" &&
      RETRYABLE_TRANSPORT_ERROR_CODES.has(code.toUpperCase())
    ) {
      return true;
    }

    if (cause instanceof Error) {
      if (cause.name === "AbortError" || cause.name === "TimeoutError") {
        return true;
      }
      cause = (cause as Error & { cause?: unknown }).cause;
      continue;
    }
    break;
  }

  const message = error.message.toLowerCase();
  if (
    message.includes("408") ||
    message.includes("429") ||
    message.includes("rate limit") ||
    message.includes("quota")
  ) {
    return true;
  }
  if (/(\b5\d\d\b)/.test(message)) return true;
  if (
    message.includes("fetch failed") ||
    message.includes("econnreset") ||
    message.includes("etimedout") ||
    message.includes("network")
  ) {
    return true;
  }
  return false;
}

/**
 * Upper bound on how much of an upstream provider error we copy into a log
 * line. Provider errors embed the raw API response body (see openai.ts /
 * gemini.ts), so they can be long — but truncating to a too-small window
 * (the previous limit was 120 chars) hid the HTTP status and detail that make
 * an outage diagnosable. 500 keeps the status + reason without dumping an
 * entire response envelope into the logs.
 */
const PROVIDER_ERROR_LOG_LIMIT = 500;

function describeProviderError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > PROVIDER_ERROR_LOG_LIMIT
    ? `${message.slice(0, PROVIDER_ERROR_LOG_LIMIT)}...`
    : message;
}

/**
 * Every text of a request used to go into a single chat completion, so the
 * response time scaled with the total output-token count and pushed cold
 * WordPress pages (100–160 segments) past the plugin's request timeout — the
 * client gave up, the page fell back to source language and the work was
 * wasted.
 *
 * Splitting the batch into chunks that run concurrently makes the latency
 * track the *slowest chunk* instead of the whole page. It also keeps each
 * completion short enough that the strict `translations` array contract in the
 * provider adapters stays reliable on large pages.
 *
 * Sizing comes from a measurement against production on 2026-08-03, taken from
 * the jobspot.at webserver, with each size sent twice so a full SaaS cache hit
 * isolates the fixed cost:
 *
 *     segments   fresh   cached   provider
 *            1   10.4s     1.4s       9.0s
 *           12   20.1s     1.4s      18.7s
 *           25   31.7s     1.3s      30.4s
 *           50   40.5s     1.4s      39.1s
 *
 * So the request's own work is only ~1.4s; the provider costs ~9s before it
 * translates anything, plus ~0.9s per segment. Chunks below roughly 8 segments
 * therefore buy almost nothing (the fixed 9s dominates) while multiplying the
 * number of provider calls, so 8 is the point where the curve flattens.
 */
export const DEFAULT_TRANSLATION_CHUNK_SIZE = 8;

/**
 * Upper bound on concurrent provider calls per request. High enough that a
 * typical page finishes in a single wave, low enough to stay clear of provider
 * rate limits — a 429 would push the whole chunk onto the fallback provider.
 */
export const DEFAULT_TRANSLATION_CHUNK_CONCURRENCY = 12;

/**
 * A count mismatch may be shape-dependent, so retry a failed multi-text chunk
 * as isolated singletons after the complete provider chain returned only count
 * mismatches for the root shape.
 *
 * The isolation limits are derived from the root chunk, not fixed: production
 * showed 28 `TranslationProviderCallBudgetError` 500s in the 3.7 days after
 * the fixed budget of 6 shipped, with the log reading "stopped at
 * provider-call budget 6 … batch size: 1" — the walk down 8→4→2→1 with a
 * two-provider chain costs 6 calls before the first singleton is even
 * attempted, so the budget killed the repair at the exact moment it had
 * isolated the problem. Retrying binary intermediate shapes adds provider
 * calls without adding evidence once the complete root chain confirmed the
 * mismatch. Trying each singleton directly needs at most one root chain plus
 * one complete chain per text: chain length x (chunk size + 1) calls for a
 * multi-text root, or one chain for an original singleton. The real cost
 * ceilings remain the request deadline below, the request-wide provider-call
 * slots, and sibling cancellation in translateTexts; the call budget remains
 * a backstop against control-flow bugs.
 */
function countMismatchIsolationLimits(
  chunkSize: number,
  chainLength: number
): { maxProviderCalls: number } {
  return {
    maxProviderCalls:
      chainLength * (chunkSize > 1 ? chunkSize + 1 : 1),
  };
}

/**
 * `/api/translate` has a 120-second route duration. Provider work gets at most
 * 100 seconds of that budget so timeout handling, conservative velocity
 * accounting, and the persistence/response path retain a 20-second margin.
 * Operators may lower the
 * deadline for stricter environments, but cannot raise it past the route-safe
 * ceiling.
 */
export const DEFAULT_TRANSLATION_REQUEST_TIMEOUT_MS = 100_000;

export type TranslationExecutionOptions = {
  onProviderDispatch?: () => void;
  onMissingModel?: () => void;
  onLunaResult?: () => void;
  /** Fresh machine work only, in input order, before glossary masking. */
  scriptCheckOriginals?: readonly string[];
  /** A rejected pairing must not initiate fallback or paid script repair. */
  validatePairing?: (results: TranslationResult[]) => boolean;
  /** Caller-owned ceiling for all provider work in this translation. */
  maxRequestTimeoutMs?: number;
  /** Caller-owned abort signal, which may start before translateTexts. */
  signal?: AbortSignal;
  /** Monotonic absolute deadline from performance.now() at caller entry. */
  deadlineAt?: number;
  /** Called immediately before each provider HTTP attempt, including fallback. */
  spendControl?: {
    beforeAttempt: (config: TranslationProviderConfig, input: TranslateTextsInput) => Promise<{
      /** Required for repairs outside separately reserved hosted Luna calls. */
      zeroCost?: boolean;
      maxOutputUnits: number;
      settle: (usage?: { inputUnits: number; outputUnits: number }) => Promise<void>;
    }>;
  };
};

export function resolveTranslationRequestTimeoutMs(
  env: TranslationEnv = process.env
): number {
  const parsed = Number.parseInt(
    (env.TRANSLATION_REQUEST_TIMEOUT_MS ?? "").trim(),
    10
  );

  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(parsed, DEFAULT_TRANSLATION_REQUEST_TIMEOUT_MS)
    : DEFAULT_TRANSLATION_REQUEST_TIMEOUT_MS;
}

function resolveTranslationExecutionTimeoutMs(
  env: TranslationEnv,
  options: TranslationExecutionOptions | undefined
): number {
  const configuredTimeoutMs = resolveTranslationRequestTimeoutMs(env);
  const callerTimeoutMs = options?.maxRequestTimeoutMs;
  const boundedTimeoutMs =
    typeof callerTimeoutMs === "number" &&
    Number.isFinite(callerTimeoutMs) &&
    callerTimeoutMs > 0
      ? Math.min(configuredTimeoutMs, Math.floor(callerTimeoutMs))
      : configuredTimeoutMs;
  return boundedTimeoutMs;
}

class TranslationProviderCallBudgetError extends Error {
  constructor(maxProviderCalls: number) {
    super(
      `Provider-call budget of ${maxProviderCalls} exhausted during count-mismatch isolation.`
    );
    this.name = "TranslationProviderCallBudgetError";
  }
}

class TranslationRootCountMismatchError extends Error {
  constructor() {
    super("Every provider returned a count mismatch for the root chunk.");
    this.name = "TranslationRootCountMismatchError";
  }
}

export class TranslationCountMismatchDeadlineError extends Error {
  constructor() {
    super(
      "Count-mismatch singleton recovery cannot fit the remaining request deadline."
    );
    this.name = "TranslationCountMismatchDeadlineError";
  }
}

type TranslationChunkBudget = {
  confirmedLuna?: boolean;
  freeRepairProvider?: TranslationProviderConfig;
  providerCalls: number;
  maxProviderCalls: number;
  /**
   * Isolated singletons run in parallel, so two branches can fail terminally
   * before the request-level abort reaches the survivor. Only the first
   * failure propagates to the caller; logging the racing sibling would just
   * duplicate the same privacy-safe line.
   */
  terminalErrorLogged: boolean;
};

function positiveIntSetting(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt((raw ?? "").trim(), 10);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveTranslationChunking(
  env: TranslationEnv = process.env
): { size: number; concurrency: number } {
  return {
    size: positiveIntSetting(
      env.TRANSLATION_CHUNK_SIZE,
      DEFAULT_TRANSLATION_CHUNK_SIZE
    ),
    concurrency: positiveIntSetting(
      env.TRANSLATION_CHUNK_CONCURRENCY,
      DEFAULT_TRANSLATION_CHUNK_CONCURRENCY
    ),
  };
}

/**
 * Counting semaphore over provider HTTP calls for one request.
 *
 * The chunk concurrency was sized to stay clear of provider rate limits.
 * Direct singleton isolation can fan out every text from several drifting
 * root chunks at once, so it must share this same request-wide ceiling rather
 * than creating an independent pool per root. Slots are held only for the
 * duration of one provider call; queued singleton workers hold no slots, so
 * they cannot deadlock the semaphore.
 */
function createProviderCallSlots(limit: number): {
  acquire(): Promise<() => void>;
} {
  let inFlight = 0;
  const waiters: Array<() => void> = [];

  return {
    async acquire() {
      while (inFlight >= limit) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      inFlight += 1;

      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight -= 1;
        waiters.shift()?.();
      };
    },
  };
}

type ProviderCallSlots = ReturnType<typeof createProviderCallSlots>;

type TranslationRootChunkResult =
  | {
      kind: "translated";
      budget: TranslationChunkBudget;
      translations: TranslationResult[];
    }
  | {
      kind: "count_mismatch";
      texts: string[];
      budget: TranslationChunkBudget;
      fullChainDurationMs: number;
    };

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }

  return chunks;
}

/**
 * Runs `worker` over `items` with at most `limit` in flight, preserving input
 * order in the result. The first rejection propagates — a partially translated
 * batch would be silently wrong, so the caller must see the failure.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  let failed = false;

  const runners = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (!failed) {
        const index = cursor++;
        if (index >= items.length) return;

        try {
          results[index] = await worker(items[index], index);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }
  );

  await Promise.all(runners);

  return results;
}

export async function translateTexts(
  input: TranslateTextsInput,
  env: TranslationEnv = process.env,
  settings?: TranslationSettingsLike | null,
  executionOptions?: TranslationExecutionOptions
): Promise<TranslationResult[]> {
  if (input.texts.length === 0) {
    return [];
  }
  executionOptions?.signal?.throwIfAborted();
  const executionTimeoutMs = resolveTranslationExecutionTimeoutMs(
    env,
    executionOptions
  );
  const localDeadlineAt = performance.now() + executionTimeoutMs;
  const callerDeadlineAt = executionOptions?.deadlineAt;
  const requestDeadlineAt =
    typeof callerDeadlineAt === "number" &&
    Number.isFinite(callerDeadlineAt) &&
    callerDeadlineAt > 0
      ? Math.min(localDeadlineAt, callerDeadlineAt)
      : localDeadlineAt;
  const requestTimeoutMs = requestDeadlineAt - performance.now();
  if (requestTimeoutMs <= 0) {
    throw new DOMException(
      "Translation provider work exceeded the request deadline.",
      "TimeoutError"
    );
  }

  const primary = resolveTranslationProviderConfig({ settings, env });
  const chain = buildFallbackProviderChain(primary, env);
  const { size, concurrency } = resolveTranslationChunking(env);
  const chunks = chunk(input.texts, size);
  // A working unrelated primary must never need a recovery grant. At the
  // first affected hop, parallel chunks share one admission (even on refusal)
  // for the entire remaining chain across all original chunks.
  const reservations = new Map<number, Promise<DispatchReservation>>();
  function reserveRootChain(index: number) {
    let reservation = reservations.get(index);
    if (!reservation) {
      // Always validate the current selection. Only eligible later hops
      // can run once this chunk has entered recovery.
      const tail = chain.slice(index + 1).filter(config => approvedRecoveryProvider(config, env));
      reservation = reserveDispatch([chain[index], ...tail], chunks.map(texts => ({ ...input, texts })), env);
      reservations.set(index, reservation);
    }
    return reservation;
  }
  const providerCallSlots = createProviderCallSlots(concurrency);
  const failedChunkController = new AbortController();
  // The request deadline is an owned timer rather than AbortSignal.timeout():
  // timeout signals use unref'ed timers, and inside a nested AbortSignal.any()
  // current Node 20.x fails to deliver the abort at all — the deadline test
  // fails deterministically on Node 20.20 with either construction of the
  // surrounding code, on main as well as here. An explicit ref'ed timer fires
  // on every supported runtime and is cleared as soon as the work settles.
  const requestTimeoutController = new AbortController();
  const requestTimeoutTimer = setTimeout(() => {
    requestTimeoutController.abort(
      new DOMException(
        "Translation provider work exceeded the request deadline.",
        "TimeoutError"
      )
    );
  }, Math.ceil(requestTimeoutMs));
  const requestSignal = AbortSignal.any([
    failedChunkController.signal,
    requestTimeoutController.signal,
    ...(executionOptions?.signal ? [executionOptions.signal] : []),
  ]);

  try {
    const rootChunks = await mapWithConcurrency(
      chunks,
      concurrency,
      async (texts): Promise<TranslationRootChunkResult> => {
        const rootAttemptStartedAt = performance.now();
        const budget: TranslationChunkBudget = {
          providerCalls: 0,
          terminalErrorLogged: false,
          ...countMismatchIsolationLimits(texts.length, chain.length),
        };
        try {
          const translations = await translateChunk(
            { ...input, texts },
            env,
            chain,
            requestSignal,
            budget,
            providerCallSlots,
            0,
            true,
            executionOptions,
            reserveRootChain,
          );
          return { kind: "translated", translations, budget };
        } catch (error) {
          if (error instanceof TranslationRootCountMismatchError) {
            return {
              kind: "count_mismatch",
              texts,
              budget,
              fullChainDurationMs: Math.max(
                1,
                performance.now() - rootAttemptStartedAt
              ),
            };
          }
          if (!failedChunkController.signal.aborted) {
            failedChunkController.abort(error);
          }
          throw error;
        }
      }
    );

    // Recovery admission only covers the original shapes and fallback hops.
    // A regular hosted Luna repair must book a separate, single-provider call.
    const finish = async (results: TranslationResult[]) => {
      if (executionOptions?.validatePairing && !executionOptions.validatePairing(results)) return results;
      const originals = executionOptions?.scriptCheckOriginals;
      if (!originals) return results;
      const daily = env.TRANSLATION_REGULAR_DAILY_CENTS;
      const pace = env.TRANSLATION_REGULAR_PER_MINUTE;
      const managedLuna = () => env.VERCEL_ENV === "production" &&
        env.TRANSLATION_REGULAR_DAILY_CENTS === daily && env.TRANSLATION_REGULAR_PER_MINUTE === pace &&
        !env.TRANSLATION_RECOVERY_CENTS && !env.TRANSLATION_RECOVERY_UNTIL &&
        env.TRANSLATION_RECOVERY_MODE === "regular" &&
        primary.provider === "openai" && approvedRecoveryProvider(primary, env) &&
        !settings?.translationApiKeyEncrypted && !settings?.translationBaseUrl &&
        (env.AI_BUDGET_ENFORCEMENT === undefined || env.AI_BUDGET_ENFORCEMENT === "off" ||
          (env.AI_BUDGET_ENFORCEMENT === "on" && !!executionOptions.spendControl));
      let attempted = false;
      for (const [index, result] of results.entries()) {
        const original = originals[index];
        if (!unexpectedTranslationScript(original, result.text, input.targetLang)) continue;
        results[index] = { text: original, originalFallback: true };
        const rootIndex = Math.floor(index / size);
        const root = rootChunks[rootIndex];
        if (attempted || root.kind !== "translated" || chunks[rootIndex].length < 2 ||
            root.budget.providerCalls >= root.budget.maxProviderCalls ||
            requestDeadlineAt - performance.now() <= resolveProviderTimeoutMs(env)) continue;

        // A successful root with one dispatch came from the primary. Never
        // change providers or reuse a recovery reservation for a free retry.
        const luna = managedLuna() && root.budget.confirmedLuna === true && root.budget.providerCalls === 1;
        const candidate = luna ? primary : reservations.size === 0 ? root.budget.freeRepairProvider : undefined;
        if (!candidate) continue;

        attempted = true;
        try {
          root.budget.providerCalls++;
          const replacement = await repairScriptOnce(
            { ...input, texts: [input.texts[index]] }, env,
            candidate, requestSignal, requestDeadlineAt, luna ? managedLuna : undefined, executionOptions,
          );
          if (replacement?.text.trim() &&
              replacement.text.trim() !== original.trim() &&
              replacement.text.trim() !== input.texts[index].trim() &&
              !unexpectedTranslationScript(original, replacement.text, input.targetLang)) {
            results[index] = replacement;
          }
        } catch (error) {
          executionOptions.signal?.throwIfAborted();
          if (!requestTimeoutController.signal.aborted ||
              error !== requestTimeoutController.signal.reason) throw error;
        }
      }
      executionOptions.signal?.throwIfAborted();
      return results;
    };

    const mismatchTextCount = rootChunks.reduce(
      (total, root) =>
        total + (root.kind === "count_mismatch" ? root.texts.length : 0),
      0
    );
    if (mismatchTextCount === 0) {
      return await finish(rootChunks.flatMap((root) =>
        root.kind === "translated" ? root.translations : []
      ));
    }

    // A real calibration wave must not start when the completed root phase has
    // already left less time than the fastest full mismatch chain observed in
    // this request. This conservative reserve is used only for admitting the
    // calibration itself; later waves use measured singleton-wave durations.
    const observedCalibrationReserveMs = Math.min(
      ...rootChunks.flatMap((root) =>
        root.kind === "count_mismatch" ? [root.fullChainDurationMs] : []
      )
    );
    const remainingBeforeCalibrationMs = Math.max(
      0,
      requestDeadlineAt - performance.now()
    );
    const calibrationSize = Math.min(concurrency, mismatchTextCount);
    if (observedCalibrationReserveMs >= remainingBeforeCalibrationMs) {
      const error = new TranslationCountMismatchDeadlineError();
      console.error(
        `[translation] count-mismatch singleton calibration cannot fit the remaining request deadline (mismatch texts: ${mismatchTextCount}, calibration texts: ${calibrationSize}).`
      );
      throw error;
    }

    try {
      requestSignal.throwIfAborted();
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        const classifiedError = new TranslationCountMismatchDeadlineError();
        console.error(
          `[translation] count-mismatch singleton calibration cannot start after the request deadline (mismatch texts: ${mismatchTextCount}, calibration texts: ${calibrationSize}).`
        );
        throw classifiedError;
      }
      throw error;
    }
    const providerChain = chain.map((entry) => entry.provider).join(" -> ");
    const singletonWork = rootChunks.flatMap((root, rootIndex) => {
      if (root.kind !== "count_mismatch") return [];
      console.warn(
        `[translation] isolating provider count mismatch after exhausting chain ${providerChain} (batch size: ${root.texts.length}).`
      );
      return root.texts.map((text) => ({
        rootIndex,
        text,
        budget: root.budget,
      }));
    });
    const calibrationWork = singletonWork.slice(0, calibrationSize);
    const remainingSingletonWaves = chunk(
      singletonWork.slice(calibrationSize),
      concurrency
    );
    const runSingletonWork = (
      work: typeof singletonWork
    ): Promise<
      Array<{ rootIndex: number; translations: TranslationResult[] }>
    > =>
      mapWithConcurrency(
        work,
        concurrency,
        async ({ rootIndex, text, budget }) => ({
          rootIndex,
          translations: await translateChunk(
            { ...input, texts: [text] },
            env,
            chain,
            requestSignal,
            budget,
            providerCallSlots,
            1,
            false,
            executionOptions,
          ),
        })
      );
    const runAdmittedSingletonWave = async (
      work: typeof singletonWork
    ): Promise<Array<{ rootIndex: number; translations: TranslationResult[] }>> => {
      try {
        const results = await runSingletonWork(work);
        requestSignal.throwIfAborted();
        return results;
      } catch (error) {
        const deadlineReason = requestSignal.aborted
          ? (requestSignal.reason ?? error)
          : null;
        if (
          deadlineReason instanceof Error &&
          deadlineReason.name === "TimeoutError"
        ) {
          const classifiedError = new TranslationCountMismatchDeadlineError();
          console.error(
            `[translation] admitted count-mismatch singleton wave reached the request deadline (mismatch texts: ${mismatchTextCount}, wave texts: ${work.length}).`
          );
          throw classifiedError;
        }
        throw error;
      }
    };

    let singletonResults: Array<{
      rootIndex: number;
      translations: TranslationResult[];
    }>;
    try {
      // Root latency is not a reliable lower bound for singleton work. Run
      // exactly one globally bounded real singleton wave, retain its results,
      // and use that measured wave only to admit the remaining work.
      const calibrationStartedAt = performance.now();
      const calibrationResults = await runAdmittedSingletonWave(calibrationWork);
      let observedWaveDurationMs = Math.max(
        1,
        performance.now() - calibrationStartedAt
      );
      singletonResults = [...calibrationResults];

      for (
        let waveIndex = 0;
        waveIndex < remainingSingletonWaves.length;
        waveIndex += 1
      ) {
        requestSignal.throwIfAborted();
        const wavesLeft = remainingSingletonWaves.length - waveIndex;
        const optimisticRemainingDurationMs =
          observedWaveDurationMs * wavesLeft;
        const remainingRequestMs = Math.max(
          0,
          requestDeadlineAt - performance.now()
        );

        if (optimisticRemainingDurationMs >= remainingRequestMs) {
          const error = new TranslationCountMismatchDeadlineError();
          console.error(
            `[translation] count-mismatch singleton recovery cannot fit the remaining request deadline (mismatch texts: ${mismatchTextCount}, calibration texts: ${calibrationSize}, remaining waves: ${wavesLeft}).`
          );
          throw error;
        }

        const waveStartedAt = performance.now();
        const waveResults = await runAdmittedSingletonWave(
          remainingSingletonWaves[waveIndex]
        );
        observedWaveDurationMs = Math.max(
          1,
          performance.now() - waveStartedAt
        );
        singletonResults.push(...waveResults);
      }
    } catch (error) {
      if (!failedChunkController.signal.aborted) {
        failedChunkController.abort(error);
      }
      throw error;
    }

    const recoveredByRoot = new Map<number, TranslationResult[]>();
    for (const { rootIndex, translations } of singletonResults) {
      const recovered = recoveredByRoot.get(rootIndex) ?? [];
      recovered.push(...translations);
      recoveredByRoot.set(rootIndex, recovered);
    }

    return await finish(rootChunks.flatMap((root, rootIndex) =>
      root.kind === "translated"
        ? root.translations
        : (recoveredByRoot.get(rootIndex) ?? [])
    ));
  } finally {
    clearTimeout(requestTimeoutTimer);
  }
}

// Called serially after all chunks have drained. No fallback or recursive
// recovery. Recheck the price and the deadline after the asynchronous gate.
async function repairScriptOnce(
  input: TranslateTextsInput,
  env: TranslationEnv,
  candidate: TranslationProviderConfig,
  signal: AbortSignal,
  deadlineAt: number,
  hostedLuna: (() => boolean) | undefined,
  options: TranslationExecutionOptions,
): Promise<TranslationResult | undefined> {
  signal.throwIfAborted();
  const hasTime = () => deadlineAt - performance.now() > resolveProviderTimeoutMs(env);
  let reservation: DispatchReservation | undefined;
  let approval;
  try {
    if (hostedLuna) {
      reservation = await reserveDispatch([candidate], [input], env);
      reservation.assertCurrent();
      signal.throwIfAborted();
      if (!hasTime() || !hostedLuna()) return;
    }
    approval = await options.spendControl?.beforeAttempt(candidate, input);
  } catch (error) {
    // Refused optional spend leaves the original. Access revocation, project
    // changes and settlement failures must still reach the API.
    if (error instanceof TranslationRecoveryLimit) return;
    if (error instanceof AiBudgetError && [
      "budget_exhausted", "per_call_cap_exceeded", "budget_unapproved", "budget_ambiguous",
      "budget_unavailable", "budget_currency_conflict", "model_not_approved", "capability_unverified",
      "price_unavailable", "price_ambiguous", "price_stale", "estimate_unbounded",
    ].includes(error.code)) return;
    throw error;
  }
  let dispatched = false;
  let usage: { inputUnits: number; outputUnits: number } | undefined;
  try {
    signal.throwIfAborted();
    if ((options.spendControl && !approval) || (!hostedLuna && !approval?.zeroCost)) return;
    const maxOutputUnits = Math.min(reservation?.limit ?? Infinity, approval ? approval.maxOutputUnits : Infinity);
    if (!Number.isFinite(maxOutputUnits) || maxOutputUnits <= 0) return;
    if (!hasTime() || (hostedLuna && (!reservation || !hostedLuna()))) return;
    try {
      let confirmedLuna = false;
      const [result] = await translateWithProvider(input, env, {
        ...candidate, maxOutputUnits,
        onConfirmedLuna: hostedLuna ? () => {
          confirmedLuna = true;
          options.onLunaResult?.();
        } : undefined,
        onUsage: reported => { usage = reported; },
      }, signal, reservation, () => {
        options.onProviderDispatch?.();
        dispatched = true;
      });
      if (hostedLuna && !confirmedLuna) return;
      if (!signal.aborted && !result?.text.includes("\0")) return result;
    } catch (error) {
      // Only the optional provider response may fail silently. Never mask
      // revocation, caller cancellation or failed accounting.
      if (!dispatched && !(error instanceof TranslationRecoveryLimit)) throw error;
      if (error instanceof OpenAIHttpError && error.missingModel) options.onMissingModel?.();
    }
  } finally {
    await approval?.settle(dispatched ? usage : { inputUnits: 0, outputUnits: 0 });
  }
}

async function translateChunk(
  input: TranslateTextsInput,
  env: TranslationEnv,
  chain: TranslationProviderConfig[],
  requestSignal: AbortSignal,
  budget: TranslationChunkBudget,
  providerCallSlots: ProviderCallSlots,
  isolationDepth = 0,
  deferRootCountMismatch = false,
  options?: TranslationExecutionOptions,
  reserveRootChain?: (index: number) => Promise<DispatchReservation>,
): Promise<TranslationResult[]> {
  const providerChain = chain.map((entry) => entry.provider).join(" -> ");

  let recovery = false;
  let reservation: DispatchReservation | undefined;
  let lastError: unknown = null;
  let everyAttemptWasCountMismatch = true;
  let index = 0;
  while (index < chain.length) {
    const candidate = chain[index];
    requestSignal.throwIfAborted();
    // Structurally unreachable while the limits match the direct-isolation
    // bound; kept as a backstop so a future control-flow bug fails loudly
    // instead of running away against the provider.
    if (budget.providerCalls >= budget.maxProviderCalls) {
      console.error(
        `[translation] count-mismatch isolation stopped at provider-call budget ${budget.maxProviderCalls} (chain: ${providerChain}, batch size: ${input.texts.length}).`
      );
      throw new TranslationProviderCallBudgetError(budget.maxProviderCalls);
    }
    budget.providerCalls += 1;

    try {
      const releaseSlot = await providerCallSlots.acquire();
      let results: TranslationResult[];
      try {
        // The request may have been aborted while this call waited for a slot.
        requestSignal.throwIfAborted();
        recovery ||= needsRecovery(candidate, env);
        if (recovery && !reservation) {
          // A trial cannot start unbooked singleton repair waves.
          if (!reserveRootChain) throw new TranslationRecoveryLimit();
          reservation = await reserveRootChain(index);
        }
        reservation?.assertCurrent();
        requestSignal.throwIfAborted();
        const approval = await options?.spendControl?.beforeAttempt(candidate, input);
        let dispatched = false;
        let usage: { inputUnits: number; outputUnits: number } | undefined;
        try {
          reservation?.assertCurrent();
          if (isolationDepth === 0) {
            budget.freeRepairProvider = !recovery && approval?.zeroCost ? candidate : undefined;
          }
          const dispatchConfig = { ...candidate };
          if (approval) {
            dispatchConfig.maxOutputUnits = approval.maxOutputUnits;
            dispatchConfig.onUsage = reported => { usage = reported; };
          }
          if (reservation) {
            if (index === 0 && candidate.provider === "openai") {
              dispatchConfig.onConfirmedLuna = () => {
                budget.confirmedLuna = true;
                options?.onLunaResult?.();
              };
            }
            dispatchConfig.maxOutputUnits = Math.min(dispatchConfig.maxOutputUnits ?? reservation.limit, reservation.limit);
          }
          results = await translateWithProvider(input, env, dispatchConfig, requestSignal, reservation, () => {
            options?.onProviderDispatch?.();
            dispatched = true;
          });
        } finally {
          // Unknown or failed provider receipts retain the conservative hold.
          await approval?.settle(dispatched ? usage : { inputUnits: 0, outputUnits: 0 });
        }
      } finally {
        releaseSlot();
      }
      requestSignal.throwIfAborted();
      for (const [resultIndex, result] of results.entries()) {
        const nulError = inspectPostgresText(result.text, {
          boundary: "translation_provider_output",
          field: "text",
          index: resultIndex,
          provider: candidate.provider,
        });
        if (nulError) {
          reportPostgresTextRejection(nulError);
          throw new TranslationProviderResponseError(
            `${candidate.provider} returned U+0000 in translation ${resultIndex + 1}.`,
          );
        }
      }
      return results;
    } catch (error) {
      if (error instanceof TranslationRecoveryLimit) throw error;
      if (options?.validatePairing && error instanceof TranslationProviderResponseError) throw error;
      if (error instanceof OpenAIHttpError && error.missingModel) {
        options?.onMissingModel?.();
        recovery ||= Boolean(env.VERCEL_ENV || env.VERCEL === "1");
      }
      lastError = error;
      const isCountMismatch =
        error instanceof TranslationProviderCountMismatchError;
      everyAttemptWasCountMismatch &&= isCountMismatch;
      // A missing model can activate recovery after the chain was built.
      // Keep other parallel chunks on their own original routing policy.
      let nextIndex = index + 1;
      while (recovery && nextIndex < chain.length && !approvedRecoveryProvider(chain[nextIndex], env)) {
        nextIndex++;
      }
      const hasNext = nextIndex < chain.length;
      const isCompleteDeferredRootMismatch =
        !recovery &&
        !hasNext &&
        everyAttemptWasCountMismatch &&
        input.texts.length > 1 &&
        isolationDepth === 0 &&
        deferRootCountMismatch;

      // A deadline can fire in the same turn that the final provider returns
      // its confirmed count mismatch. Preserve that completed root evidence so
      // request-wide admission can classify the exhausted recovery budget;
      // every incomplete, non-mismatch, or non-root abort still propagates.
      if (requestSignal.aborted) {
        if (isCompleteDeferredRootMismatch) {
          throw new TranslationRootCountMismatchError();
        }
        throw requestSignal.reason ?? error;
      }

      // Recoverable provider response / quota / rate-limit / 5xx / network
      // error with another provider still to try: warn rather than error — the
      // request can still succeed via the fallback — but log the classified error
      // and the chain so a recurring failover is visible.
      if (hasNext && isProviderFailoverError(error)) {
        // Count mismatches are expected while an already-isolated child is
        // narrowed further. Logging every internal node would amplify a
        // single upstream contract failure; the root attempt still records
        // the provider failover and a privacy-safe isolation summary.
        if (!isCountMismatch || isolationDepth === 0) {
          console.warn(
            `[translation] provider ${candidate.provider} failed; falling back to ${chain[nextIndex].provider} (chain: ${providerChain}). ${describeProviderError(error)}`
          );
        }
        index = nextIndex;
        continue;
      }

      if (isCompleteDeferredRootMismatch) {
        throw new TranslationRootCountMismatchError();
      }

      // Terminal failure: either the last provider in the chain failed, or the
      // error is one we deliberately surface to the operator (auth / bad
      // request). This is what the caller turns into a 5xx, so log it at error
      // level with the failing provider, the full message and the attempted
      // chain — the previous code logged nothing here and left only the route's
      // generic "[/api/translate] Fehler" line.
      if (!budget.terminalErrorLogged) {
        budget.terminalErrorLogged = true;
        console.error(
          `[translation] translation failed via ${candidate.provider}${
            hasNext ? " (non-failover error, not retrying)" : " (last provider in chain)"
          } (chain: ${providerChain}). ${describeProviderError(error)}`
        );
      }
      throw error;
    }
  }

  // Unreachable: the chain always contains at least the primary provider.
  console.error(
    `[translation] pipeline produced no result (chain: ${providerChain}).`
  );
  throw lastError instanceof Error
    ? lastError
    : new Error("Translation pipeline produced no result");
}
