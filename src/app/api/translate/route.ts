import { recordTranslationFailure, TranslationRecoveryLimit, TranslationRecoveryOversize } from "@/lib/translation-recovery";
import { sendTranslationFailureAlert } from "@/lib/email";
import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";
import { AiBudgetError } from "@/lib/ai-budget-math";
import { reserveAiSpend, settleAiSpend } from "@/lib/ai-budget";
import { preflightTranslationAction } from "@/lib/ai-action-preflight";
import { currentAiBudgetEnforcementState, selectAiBudgetSpendControl } from "@/lib/ai-budget-enforcement";
import { validateTranslationProviderConfig } from "@/lib/translation-config";
import { textsBeforeSwitch } from "@/lib/translation-edition";
import { recordTranslationContexts } from "@/lib/translation-context";
import { encodeWordpressCacheInvalidationKey, glossaryDispatchFingerprint, glossaryRuleVersion } from "@/lib/url-operations";
import { buildTranslationContext } from "@/lib/translation-context-settings";
import { recordTranslationTypes } from "@/lib/translation-type-observations";
import { validateApiKey } from "@/lib/api-keys";
import { getEffectiveWordsLimit } from "@/lib/billing-plans";
import { crossedQuotaThresholds } from "@/lib/quota-usage";
import { maybeSendQuotaAlerts } from "@/lib/quota-alert";
import { maybeAutoUpgradeAfterUsage } from "@/lib/auto-upgrade";
import {
  countWords,
  resolveTranslationProvider,
  TranslationCountMismatchDeadlineError,
  translateTexts,
} from "@/lib/translation";
import { db } from "@/lib/db";
import { appendProjectAuditEvent } from "@/lib/audit-events";
import {
  buildGlossaryProtection,
  hasGlossaryProtection,
} from "@/lib/glossary";
import { TranslationProviderResponseError } from "@/lib/translation-types";
import { germanToEnglish, prepareTranslationBatch, usableSavedText } from "@/lib/translation-pairing";
import {
  getUsageMonthKey,
  incrementUsageRecord,
  OfferQuotaExceeded,
  recordTranslationBatch,
  upsertTranslatedUrlHit,
} from "@/lib/translation-batches";
import { computeTranslationHash } from "@/lib/translation-hash";
import { queueProjectWebhookEvent } from "@/lib/project-webhook-delivery";
import {
  TRANSLATE_RATE_LIMIT_SCOPE,
  buildRateLimitHeaders,
  consumeRateLimit,
  consumeTranslateWordVelocity,
  getRateLimitConfig,
  getTranslateWordVelocityPolicy,
  reportTranslateVelocityOutcome,
  releaseTranslateWordVelocity,
} from "@/lib/rate-limit";
import { shouldRejectTranslateRequest } from "@/lib/translate-quota";
import { apiProblem, validationProblem } from "@/lib/problem-details";
import {
  API_IDEMPOTENCY_RETENTION_MS,
  PrismaApiIdempotencyStore,
  executeIdempotently,
  reportApiIdempotencyReplay,
  validateApiIdempotencyKey,
  type StoredApiResponse,
} from "@/lib/api-idempotency";
import { findOrganizationTranslationMemory } from "@/lib/translation-memory";
import { resetTranslationWorkflowAfterContentEdit } from "@/lib/translation-workflow";
import {
  assertPostgresTextFields,
  inspectPostgresText,
  reportPostgresTextRejection,
} from "@/lib/postgres-text";
import { shouldCreateFreshTranslations } from "@/lib/automatic-translation";
import { targetLocaleFallbacks } from "@/lib/project-language-lifecycle";
import {
  lockAndValidateProjectLanguageWrite,
  lockProjectRuntimeConfiguration,
} from "@/lib/project-runtime-configuration-lock";
import { canManageProjectForWrite } from "@/lib/project-access";
import { urlProviderConfiguration } from "@/lib/url-operations";

export const runtime = "nodejs";

/**
 * Fresh translations are provider-bound work: even chunked and parallelized
 * (see `resolveTranslationChunking`) a large page takes several seconds, and a
 * failover to the next provider doubles that.
 *
 * Pinned rather than left to the platform default, which was high enough that
 * three requests in 24h burned a full 300s on a hung upstream. 120s is sized
 * from the parts: a chunk needs ~16s, `DEFAULT_PROVIDER_TIMEOUT_MS` caps one
 * provider call at 45s, and a chain is primary + fallback — so a worst-case
 * hang-then-recover still finishes here, while a runaway dies 2.5x sooner.
 */
export const maxDuration = 120;

// BotType - same values as the legacy translation contract
export const BotType = {
  HUMAN: 0,
  OTHER: 1,
  GOOGLE: 2,
  BING: 3,
  YAHOO: 4,
  BAIDU: 5,
  YANDEX: 6,
} as const;

/**
 * POST /api/translate?api_key=dg_live_...
 *
 * Drop-in-compatible translation endpoint.
 * Accepts both:
 *   - ?api_key=... query param (legacy client format)
 *   - Authorization: Bearer ... header (Deepglot-native)
 *
 * Request body:
 * {
 *   l_from: string,          // ISO 639-1 source language
 *   l_to: string,            // ISO 639-1 target language
 *   words: [{w: string, t: number}],
 *   request_url?: string,    // URL where request comes from (for stats)
 *   title?: string,          // Page title (for stats)
 *   bot?: number,            // BotType (0=human, 2=Google, etc.)
 *   quota_probe?: boolean,   // Health-check flag: reject when quota is exhausted even on cache hits
 * }
 *
 * Response (drop-in-compatible):
 * {
 *   l_from: string,
 *   l_to: string,
 *   request_url: string,
 *   title: string,
 *   bot: number,
 *   cache_only: boolean,       // true when uncached identities must not be persisted
 *   from_words: string[],
 *   to_words: (string | null)[], // null for an unresolved position alongside fresh paid hits
 *   unresolved_indices?: number[],
 * }
 */
type ValidatedApiKeyRecord = NonNullable<
  Awaited<ReturnType<typeof validateApiKey>>
>;

export async function executeAuthenticatedTranslateRequest(
  req: NextRequest,
  apiKeyRecord: Pick<ValidatedApiKeyRecord, "id" | "project">,
  parsedBodyOverride?: unknown,
  forceRetranslate?: {
    actorId: string;
    settingsVersion: string | null;
    providerConfiguration: readonly [string | null, string | null, string | null, string | null];
    hashes: ReadonlySet<string>;
    versions: ReadonlyMap<string, string>;
    glossaryVersion: string;
    onProviderDispatch?: () => void;
    receipt?: { id: string; projectId: string; urlId: string; actorId: string; urlPath: string; langTo: string; totalEligibleSegments: number; remainingSegments: number; nextAfterId: string | null };
  },
) {
  let reportFailure = false;
  try {
    // 2. Persistent rate limiting per API key
    const rateLimit = await consumeRateLimit({
      scope: TRANSLATE_RATE_LIMIT_SCOPE,
      subject: apiKeyRecord.id,
      limit: getRateLimitConfig().translatePerMinute,
    });

    if (!rateLimit.allowed) {
      return apiProblem({
        status: 429,
        title: "Rate limit exceeded",
        detail: `Rate Limit überschritten. Maximal ${rateLimit.limit} Anfragen pro Minute.`,
        code: "rate_limit_exceeded",
        instance: "/api/translate",
        extensions: { retry_after: rateLimit.retryAfterSeconds },
        headers: buildRateLimitHeaders(rateLimit),
      });
    }

    // 3. Parse request body
    let parsedBody = parsedBodyOverride;
    if (parsedBodyOverride === undefined) {
      try {
        parsedBody = await req.json();
      } catch {
        return validationProblem({
          detail: "Der Request-Body muss gültiges JSON enthalten.",
          instance: "/api/translate",
          errors: { body: ["Ungültiges JSON"] },
        });
      }
    }

    const body = parsedBody as {
      l_from: string;
      l_to: string;
      words: Array<{ t: number; w: string }>;
      request_url?: string;
      title?: string;
      bot?: number;
      quota_probe?: boolean;
    };

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return validationProblem({
        detail: "Der Request-Body muss ein JSON-Objekt sein.",
        instance: "/api/translate",
        errors: { body: ["JSON-Objekt erwartet"] },
      });
    }

    const {
      l_from,
      l_to,
      words,
      request_url = "",
      title = "",
      bot = 0,
      quota_probe: quotaProbe = false,
    } = body;

    const validationErrors: Record<string, string[]> = {};
    if (
      !Array.isArray(words) ||
      words.length === 0 ||
      words.some((word) => !word || typeof word.w !== "string")
    ) {
      validationErrors.words = [
        "Mindestens ein gültiger Texteingang ist erforderlich.",
      ];
    }
    if (typeof l_from !== "string" || !l_from.trim()) {
      validationErrors.l_from = ["Erforderlich"];
    }
    if (typeof l_to !== "string" || !l_to.trim()) {
      validationErrors.l_to = ["Erforderlich"];
    }

    const rejectNul = (value: unknown, field: string, index?: number) => {
      if (typeof value !== "string") return;
      const error = inspectPostgresText(value, {
        boundary: "translate_api_input",
        field,
        ...(index === undefined ? {} : { index }),
      });
      if (!error) return;

      reportPostgresTextRejection(error);
      validationErrors[field] = [
        "NUL-Zeichen (U+0000) sind in Übersetzungstexten nicht erlaubt.",
      ];
    };

    if (Array.isArray(words)) {
      words.forEach((word, index) => {
        if (word && typeof word === "object") {
          rejectNul((word as { w?: unknown }).w, `words.${index}.w`, index);
        }
      });
    }
    rejectNul(l_from, "l_from");
    rejectNul(l_to, "l_to");
    rejectNul(request_url, "request_url");
    rejectNul(title, "title");

    if (Object.keys(validationErrors).length > 0) {
      return validationProblem({
        detail: "Der Request enthält fehlende oder ungültige Felder.",
        instance: "/api/translate",
        errors: validationErrors,
      });
    }

    // Skip fresh provider calls (and quota) for ALL bot traffic, serving it
    // from cache only. The threshold is OTHER, not GOOGLE: BotType.OTHER (1) is
    // "generic crawler/tool", so `>= GOOGLE` wrongly billed every unnamed
    // crawler as human. Combined with the plugin previously hardcoding bot=0,
    // crawlers grinding the long-tail archive burned the whole monthly quota
    // (issue #147). Humans (0) still translate; cache hits are served below
    // regardless, so bots keep getting already-translated content.
    const isBot = bot >= BotType.OTHER;

    // 4. Validate target language
    const project = apiKeyRecord.project;
    const targetLanguage = project.languages.find((language) =>
      language.isActive && language.langCode.toLowerCase() === l_to.toLowerCase(),
    );
    let canCreateFreshTranslations = shouldCreateFreshTranslations({
      isBot,
      automaticTranslation: project.settings?.automaticTranslation === false || project.settings?.providerReconnectRequired === true || targetLanguage?.automaticTranslation === false ? false : true,
    });
    let providerSettings = project.settings;
    let providerName = isBot
      ? "bot"
      : canCreateFreshTranslations
        ? "cache"
        : "disabled";
    const allowedLangs = project.languages
      .filter((language) => language.isActive)
      .map((language) => language.langCode.toLowerCase());

    if (l_from.toLowerCase() !== project.originalLang.toLowerCase()) {
      return validationProblem({
        detail: `Source language '${l_from}' must match the project's original language.`,
        instance: "/api/translate",
        errors: {
          l_from: [
            "Source language must match the project's original language.",
          ],
        },
      });
    }

    if (!allowedLangs.includes(l_to.toLowerCase())) {
      return validationProblem({
        detail: `Sprache '${l_to}' ist für dieses Projekt nicht aktiviert`,
        instance: "/api/translate",
        errors: { l_to: ["Sprache ist für dieses Projekt nicht aktiviert."] },
      });
    }

    // 5. Cache lookup and glossary protection
    const texts = words.map((w) => w.w);
    const translatedTexts: string[] = new Array(texts.length);
    const glossaryRules = await db.glossaryRule.findMany({
      where: {
        projectId: project.id,
        langFrom: l_from,
        langTo: l_to,
      },
      orderBy: [{ originalTerm: "desc" }, { updatedAt: "desc" }],
    });
    const hashes = texts.map((text) =>
      text?.trim() ? computeTranslationHash(text, l_from, l_to) : "",
    );
    const cachedTranslations = await db.translation.findMany({
      where: {
        projectId: project.id,
        originalHash: { in: hashes.filter(Boolean) },
      },
    });
    // Only after the rows were read, see textsBeforeSwitch().
    const readBeforeSwitch = async (wanted: string[]) =>
      !forceRetranslate && l_from.toLowerCase() === "de" && l_to.toLowerCase() === "en"
        ? textsBeforeSwitch(db, project.id, targetLanguage?.id, req.headers.get("X-Deepglot-Cursor"), wanted)
        : new Map<string, string | null>();
    const beforeSwitch = await readBeforeSwitch(texts);
    if (forceRetranslate) {
      for (const cached of cachedTranslations) {
        if (!forceRetranslate.hashes.has(cached.originalHash)) continue;
        if (cached.updatedAt.toISOString() !== forceRetranslate.versions.get(cached.originalHash)) {
          return apiProblem({ status: 409, title: "URL preview expired", detail: "Translation changed since preview.", code: "stale_url_preview", instance: "/api/translate" });
        }
      }
    }
    const cachedByHash = new Map(
      cachedTranslations.map((translation) => [
        translation.originalHash,
        translation,
      ]),
    );
    const fallbackLocales = targetLocaleFallbacks(l_to).slice(1);
    const fallbackHashes = fallbackLocales.flatMap((locale) =>
      texts.filter((text) => text?.trim()).map((text) => computeTranslationHash(text, l_from, locale)),
    );
    const fallbackTranslations = fallbackHashes.length > 0
      ? await db.translation.findMany({
          where: { projectId: project.id, originalHash: { in: fallbackHashes }, langFrom: l_from, langTo: { in: fallbackLocales } },
        })
      : [];
    const fallbackByHash = new Map(fallbackTranslations.map((item) => [item.originalHash, item]));
    const translationMemoryByHash = project.settings?.translationMemory
      ? await findOrganizationTranslationMemory(db, {
          organizationId: project.organizationId,
          targetProjectId: project.id,
          originalHashes: hashes.filter(Boolean),
          langFrom: l_from,
          langTo: l_to,
        })
      : new Map();

    let pendingTranslations: Array<{
      index: number;
      hash: string;
      wordCount: number;
      protection: ReturnType<typeof buildGlossaryProtection>;
    }> = [];

    const withheld = new Set<number>();
    // An edition may be activated while the provider is working. The rows then
    // already contain it, but this page still shows the older one.
    const keepRenderedEdition = async () => {
      if (pendingTranslations.length === 0) return;
      const switched = await readBeforeSwitch(pendingTranslations.map((item) => texts[item.index]));
      for (const { index } of pendingTranslations) {
        const earlier = switched.get(texts[index]);
        if (earlier === undefined) continue;
        if (earlier === null) withheld.add(index);
        translatedTexts[index] = earlier ?? texts[index];
      }
    };
    let totalWords = 0;
    let cachedWords = 0;
    let manualWords = 0;
    let glossaryWords = 0;

    for (let index = 0; index < texts.length; index += 1) {
      const text = texts[index];

      if (!text?.trim()) {
        translatedTexts[index] = text;
        continue;
      }

      const wordCount = countWords(text);
      totalWords += wordCount;

      const protection = buildGlossaryProtection(text, glossaryRules);
      if (hasGlossaryProtection(protection)) {
        glossaryWords += protection.glossaryWords;
      }

      const hash = hashes[index];
      const cached = cachedByHash.get(hash);
      // This page is rendered with an older edition. Never add a part of the
      // current one, and never ask a provider for it.
      const earlier = beforeSwitch.get(text);
      if (earlier !== undefined) {
        if (earlier === null) withheld.add(index);
        else cachedWords += wordCount;
        translatedTexts[index] = earlier ?? text;
        continue;
      }
      // Withhold suspect machine hits without turning a read into paid work.
      if (cached && !forceRetranslate?.hashes.has(hash) && !usableSavedText(cached)) {
        withheld.add(index);
        translatedTexts[index] = text;
        continue;
      }
      const glossaryInvalidatesCache =
        cached &&
        !cached.isManual &&
        protection.latestRuleUpdatedAt &&
        cached.updatedAt < protection.latestRuleUpdatedAt;

      if (cached && !glossaryInvalidatesCache && !forceRetranslate?.hashes.has(hash)) {
        translatedTexts[index] = cached.translatedText;
        if (cached.isManual) {
          manualWords += wordCount;
        } else {
          cachedWords += wordCount;
        }
        continue;
      }

      const memoryHit = translationMemoryByHash.get(hash);
      if (memoryHit && !forceRetranslate?.hashes.has(hash)) {
        translatedTexts[index] = memoryHit.translatedText;
        manualWords += wordCount;
        continue;
      }

      // A regional variant may reuse existing parent content until an exact
      // translation exists. Glossary-protected text keeps its variant rules.
      const parentTranslation = !hasGlossaryProtection(protection)
        ? fallbackLocales.map((locale) => fallbackByHash.get(computeTranslationHash(text, l_from, locale))).find(Boolean)
        : undefined;
      if (parentTranslation) {
        if (!usableSavedText(parentTranslation)) {
          withheld.add(index);
          translatedTexts[index] = text;
          continue;
        }
        translatedTexts[index] = parentTranslation.translatedText;
        cachedWords += wordCount;
        continue;
      }

      pendingTranslations.push({
        index,
        hash,
        wordCount,
        protection,
      });
    }

    // API-key validation returns a useful project snapshot, but settings can
    // change while cache/glossary work runs. Re-read immediately before any
    // quota reservation or provider call. Disabling automatic translation now
    // downgrades the request to cache-only without incurring fresh spend.
    if (pendingTranslations.length > 0 && canCreateFreshTranslations) {
      const currentRuntimeConfiguration = await db.project.findUnique({
        where: { id: project.id },
        select: {
          originalLang: true,
          languages: {
            where: { isActive: true },
            select: { langCode: true, automaticTranslation: true },
          },
          settings: true,
        },
      });
      const sourceLanguageStillMatches =
        currentRuntimeConfiguration?.originalLang.toLowerCase() ===
        l_from.toLowerCase();
      const targetLanguageStillActive =
        currentRuntimeConfiguration?.languages.some(
          (language) => language.langCode.toLowerCase() === l_to.toLowerCase(),
        ) ?? false;
      if (!sourceLanguageStillMatches || !targetLanguageStillActive) {
        return apiProblem({
          status: 409,
          title: "Project language configuration changed",
          detail:
            "The project's source or target language changed while this request was prepared. Retry with the current runtime configuration.",
          code: "project_language_configuration_changed",
          instance: "/api/translate",
        });
      }

      providerSettings = currentRuntimeConfiguration?.settings ?? null;
      canCreateFreshTranslations = shouldCreateFreshTranslations({
        isBot,
        automaticTranslation: providerSettings?.automaticTranslation === false || providerSettings?.providerReconnectRequired === true || currentRuntimeConfiguration?.languages.find((language) => language.langCode.toLowerCase() === l_to.toLowerCase())?.automaticTranslation === false ? false : true,
      });
      providerName = canCreateFreshTranslations ? "cache" : "disabled";
    }

    // Suppress each rejected pending item independently, including when a
    // later visit changes order, splits a batch or adds a new neighbour.
    const checkPairing = germanToEnglish(l_from, l_to);
    const pairingScope = checkPairing && !forceRetranslate && canCreateFreshTranslations
      ? `pairing:${project.id}` : null;
    if (pairingScope && pendingTranslations.length) {
      const held = await db.apiIdempotencyRecord.findMany({
        where: { scope: pairingScope, keyHash: { in: pendingTranslations.map(item => item.hash) },
          expiresAt: { gt: new Date() } },
        select: { keyHash: true },
      });
      const heldHashes = new Set(held.map(item => item.keyHash));
      pendingTranslations = pendingTranslations.filter(item => {
        if (!heldHashes.has(item.hash)) return true;
        withheld.add(item.index);
        translatedTexts[item.index] = texts[item.index];
        return false;
      });
    }

    // 6. Check usage limits after cache/manual/glossary short-circuiting.
    // Cache hits bypass the pending-word check so an expired or past-due
    // subscription still serves already-translated content; only fresh
    // provider calls are gated. `quota_probe` is the exception: health checks
    // must fail when the monthly quota is exhausted even if the probe text is
    // already cached (meinhaushalt.at 2026-06-10). PAST_DUE/INACTIVE/CANCELED
    // are soft-capped at the FREE-tier ceiling by getEffectiveWordsLimit.
    let translatedWords = canCreateFreshTranslations
      ? pendingTranslations.reduce((sum, item) => sum + item.wordCount, 0)
      : 0;
    const subscription = project.organization.subscription;
    const wordsLimit = getEffectiveWordsLimit(subscription);
    const currentMonth = getUsageMonthKey();

    // Hoisted so the post-translation block can detect a threshold crossing
    // for the owner quota alert (#148).
    let wordsUsedThisMonth = 0;
    if (canCreateFreshTranslations && (translatedWords > 0 || quotaProbe)) {
      const usageAggregate = await db.usageRecord.aggregate({
        where: { organizationId: project.organizationId, month: currentMonth },
        _sum: { words: true },
      });

      wordsUsedThisMonth = usageAggregate._sum.words ?? 0;

      if (
        shouldRejectTranslateRequest({
          wordsUsed: wordsUsedThisMonth,
          wordsLimit,
          pendingWordCount: translatedWords,
          quotaProbe,
        })
      ) {
        if (translatedWords > 0) {
          // Quota is effectively reached: this batch is rejected before it can
          // increment usage, so usage rarely crosses 100% by increment — the 402
          // itself is the "reached" signal. Alert the org owner once (#148).
          await maybeSendQuotaAlerts({
            organizationId: project.organizationId,
            organizationName: project.organization.name,
            month: currentMonth,
            thresholds: [100],
            wordsUsed: wordsUsedThisMonth,
            wordsLimit,
            signal: AbortSignal.timeout(5_000),
          });
        }

        return apiProblem({
          status: 402,
          title: "Quota exhausted",
          detail: "Monatliches Wortlimit erreicht",
          code: "quota_exhausted",
          instance: "/api/translate",
          extensions: {
            used: wordsUsedThisMonth,
            limit: wordsLimit,
          },
        });
      }
    }

    // 6b. Per-org fresh-word velocity limit (#203). The monthly quota caps the
    // total; this caps the RATE of fresh, provider-billed spend over a fixed
    // window, atomically. It is the authoritative bound the WordPress plugin's
    // soft per-IP caps (v0.8.4) cannot provide: a distributed attacker rotating
    // IPs through the dynamic-translate proxy still funnels through this org's
    // API keys, so a per-ORG atomic cap stops them from draining the monthly
    // quota (which is itself per-org) in minutes — keying per project would let
    // an org with N sites drain N× the rate against one shared pool.
    //
    // Charged for EVERY fresh (uncached) spend: cache hits and bots are exempt
    // (translatedWords is 0 / the block is skipped), but `quota_probe` is NOT
    // exempt — it is an attacker-settable body flag and the spend/usage block
    // below does not honor it, so exempting velocity here would let
    // `quota_probe: true` bypass the limit at full spend.
    let velocityReservation: {
      organizationId: string;
      words: number;
      reservationResetAt: Date;
    } | null = null;
    if (canCreateFreshTranslations && translatedWords > 0) {
      const velocityPolicy = getTranslateWordVelocityPolicy(wordsLimit);
      const velocity = await consumeTranslateWordVelocity({
        organizationId: project.organizationId,
        words: translatedWords,
        limit: velocityPolicy.limit,
      });
      reportTranslateVelocityOutcome({
        result: velocity,
        freshWords: translatedWords,
        limitSource: velocityPolicy.source,
        actorClass: "human",
        surface: "translate_api",
        itemCount: pendingTranslations.length,
        retryProtection: req.headers.has("Idempotency-Key")
          ? "idempotency_key"
          : "none",
        organizationId: project.organizationId,
        projectId: project.id,
        requestFingerprintInput: JSON.stringify([
          l_from,
          l_to,
          request_url,
          pendingTranslations.map((item) => texts[item.index]),
        ]),
      });

      if (!velocity.allowed) {
        if (velocity.outcome === "oversize") {
          return apiProblem({
            status: 422,
            title: "Translation request too large",
            detail:
              "Diese einzelne Anfrage überschreitet das vollständige Wortgeschwindigkeitslimit und muss in kleinere Anfragen geteilt werden.",
            code: "velocity_request_too_large",
            instance: "/api/translate",
          });
        }

        if (velocity.outcome === "blocked") {
          return apiProblem({
            status: 429,
            title: "Translation velocity limited",
            detail:
              "Übersetzungs-Geschwindigkeitslimit erreicht. Bitte in Kürze erneut versuchen.",
            code: "velocity_limited",
            instance: "/api/translate",
            extensions: { retry_after: velocity.retryAfterSeconds },
            headers: buildRateLimitHeaders(velocity),
          });
        }
      }

      velocityReservation = {
        organizationId: project.organizationId,
        words: translatedWords,
        reservationResetAt: velocity.resetAt,
      };
    }

    // Establish the final dispatch boundary after quota/velocity work and
    // immediately before the provider starts. A configuration change before
    // this lock is still pre-spend and can safely refund the exact reservation;
    // after the first provider dispatch, the reservation is never refunded.
    let approvedExamples: Array<{ originalText: string; translatedText: string }> = [];
    const refundBeforeProvider = async () => {
        if (!velocityReservation) return;
        const reservation = velocityReservation;
        velocityReservation = null;
        try {
          await releaseTranslateWordVelocity(reservation);
        } catch (error) {
          // A failed pre-provider refund is conservative: no provider work is
          // dispatched, and retaining the reservation cannot weaken the cap.
          console.error(
            "[/api/translate] Velocity reservation refund failed:",
            error,
          );
        }
    };
    if (pendingTranslations.length > 0 && canCreateFreshTranslations) {

      try {
        const dispatchConfiguration = await db.$transaction(async (tx) => {
          const languageConfigurationIsCurrent =
            await lockAndValidateProjectLanguageWrite(tx, {
              projectId: project.id,
              sourceLanguages: [l_from],
              targetLanguages: [l_to],
            });
          if (!languageConfigurationIsCurrent) {
            return { kind: "language_configuration_changed" } as const;
          }

          if (forceRetranslate && !(await canManageProjectForWrite(tx, forceRetranslate.actorId, project.id))) {
            return { kind: "manager_access_revoked" } as const;
          }

          if (forceRetranslate) {
            const currentRules = await tx.glossaryRule.findMany({
              where: { projectId: project.id, langFrom: l_from, langTo: l_to },
              select: { id: true, updatedAt: true },
            });
            if (glossaryRuleVersion(currentRules) !== forceRetranslate.glossaryVersion) {
              return { kind: "stale_url_preview" } as const;
            }
          }

          const settings = await tx.projectSettings.findUnique({
            where: { projectId: project.id },
          });
          if (forceRetranslate && (
            (settings?.updatedAt.toISOString() ?? null) !== forceRetranslate.settingsVersion ||
            JSON.stringify(urlProviderConfiguration(settings)) !== JSON.stringify(forceRetranslate.providerConfiguration)
          )) return { kind: "stale_url_preview" } as const;
          return settings?.automaticTranslation === false || settings?.providerReconnectRequired === true
            ? ({ kind: "automatic_translation_disabled", settings } as const)
            : ({ kind: "ready", settings } as const);
        });

        if (dispatchConfiguration.kind === "language_configuration_changed") {
          await refundBeforeProvider();
          return apiProblem({
            status: 409,
            title: "Project language configuration changed",
            detail:
              "The project's source or target language changed before provider dispatch. Retry with the current runtime configuration.",
            code: "project_language_configuration_changed",
            instance: "/api/translate",
          });
        }

        if (dispatchConfiguration.kind === "manager_access_revoked") {
          await refundBeforeProvider();
          return apiProblem({ status: 403, title: "Manager access revoked", detail: "Current project management access is required for this URL operation.", code: "manager_access_revoked", instance: "/api/translate" });
        }

        if (dispatchConfiguration.kind === "stale_url_preview") {
          await refundBeforeProvider();
          return apiProblem({ status: 409, title: "URL preview expired", detail: "Confirmed project settings or glossary rules changed before provider dispatch. No provider work started.", code: "stale_url_preview", instance: "/api/translate" });
        }

        providerSettings = dispatchConfiguration.settings;
        if (dispatchConfiguration.kind === "automatic_translation_disabled") {
          await refundBeforeProvider();
          canCreateFreshTranslations = false;
          providerName = "disabled";
          translatedWords = 0;
        } else {
          providerName = resolveTranslationProvider(
            undefined,
            providerSettings,
          );
          approvedExamples = providerSettings?.useApprovedTranslationsAsContext
            ? await db.translation.findMany({
                where: {
                  projectId: project.id,
                  langFrom: l_from,
                  langTo: l_to,
                  OR: [{ isManual: true }, { workflowStatus: "APPROVED" }],
                },
                orderBy: { updatedAt: "desc" },
                take: 12,
                select: { originalText: true, translatedText: true },
              })
            : [];
        }
      } catch (error) {
        await refundBeforeProvider();
        throw error;
      }
    }

    // 7. Translate uncached strings via the configured provider.
    if (pendingTranslations.length > 0 && canCreateFreshTranslations) {
      const projectContext = buildTranslationContext({
        settings: providerSettings,
        texts: pendingTranslations.map((item) => texts[item.index]),
        glossaryRules,
        examples: approvedExamples,
      });
      const batch = prepareTranslationBatch(
        pendingTranslations, texts, checkPairing, providerName === "mock",
      );
      const dispatchInput = {
        texts: batch.texts,
        sourceLang: l_from, targetLang: l_to,
        ...(projectContext ? { projectContext } : {}),
      };
      const aiBudgetEnforcement = currentAiBudgetEnforcementState();
      if (aiBudgetEnforcement === "active") {
        try {
          const quote = await preflightTranslationAction({
            organizationId: project.organizationId, projectId: project.id,
            dispatchInput, settings: providerSettings,
          });
          if (!quote.allowed) throw new AiBudgetError("budget_exhausted",
            "The complete configured provider action exceeds an approved ceiling.");
        } catch (error) {
          await refundBeforeProvider();
          throw error;
        }
      }
      // Under active enforcement, a rejected reservation is still pre-provider
      // and refunds velocity. Once one reservation commits, keep the charge
      // even if later attempts fail or the provider outcome is unknown.
      let providerStarted = false;
      let dispatches = 0;
      let lunaResults = 0;
      const markProviderStarted = () => {
        dispatches++;
        providerStarted = true;
        velocityReservation = null;
        forceRetranslate?.onProviderDispatch?.();
      };
      const requestGroupKey = `${apiKeyRecord.id}:${req.headers.get("Idempotency-Key")?.trim() || crypto.randomUUID()}`;
      const dispatchId = crypto.randomUUID();
      let attemptNumber = 0;
      const results: Awaited<ReturnType<typeof translateTexts>> =
        await translateTexts(
          dispatchInput,
          undefined,
          providerSettings,
          {
            onProviderDispatch: markProviderStarted,
            validatePairing: checkPairing ? results => batch.restore(results) !== null : undefined,
            onLunaResult: () => { lunaResults++; },
            onMissingModel: () => { reportFailure = true; },
            scriptCheckOriginals: pendingTranslations.map((item) => texts[item.index]),
            spendControl: selectAiBudgetSpendControl(aiBudgetEnforcement, {
              beforeAttempt: async (candidate, input) => {
                validateTranslationProviderConfig(candidate);
                const sequence = attemptNumber++;
                const approval = await reserveAiSpend({
                  organizationId: project.organizationId,
                  projectId: project.id,
                  requestGroupKey,
                  dispatchId,
                  requestKey: `${requestGroupKey}:${sequence}`,
                  actorKind: "API_KEY",
                  actorId: apiKeyRecord.id,
                  action: input.projectContext ? "CONTEXT_TRANSLATION" : "TRANSLATION",
                  sourceLang: l_from,
                  targetLang: l_to,
                  expectedSettingsUpdatedAt: providerSettings?.updatedAt.toISOString() ?? null,
                  expectedGlossaryFingerprint: glossaryDispatchFingerprint(glossaryRules),
                  expectedProjectContext: projectContext ?? null,
                  contextSourceTexts: pendingTranslations.map((item) => texts[item.index]),
                  provider: candidate.provider,
                  model: candidate.model || candidate.provider,
                  input,
                });
                return {
                  zeroCost: approval.unit === "ZERO_COST" && approval.reservedMicros === "0",
                  maxOutputUnits: approval.maxOutputUnits,
                  settle: async (usage?: { inputUnits: number; outputUnits: number }) => {
                    await settleAiSpend(approval.reservationId, usage);
                  },
                };
              },
            }),
          },
        ).catch(async (error) => {
          if (!providerStarted) await refundBeforeProvider();
          if (checkPairing && providerStarted && error instanceof TranslationProviderResponseError) return [];
          throw error;
        });

      const restored = batch.restore(results);
      if (!restored && pairingScope) {
        // Keep the paid attempt settled. No word usage, translation writes,
        // new provider call or immediate background retry for this rejection.
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const active = await db.$transaction(async tx => {
          if (!await lockAndValidateProjectLanguageWrite(tx, {
            projectId: project.id, sourceLanguages: [l_from], targetLanguages: [l_to],
          })) return false;
          const keys = [...new Set(pendingTranslations.map(item => item.hash))];
          const scope = pairingScope;
          await tx.apiIdempotencyRecord.createMany({
            data: keys.map(keyHash => ({ scope, keyHash, requestHash: keyHash,
              status: "REJECTED", expiresAt, leaseExpiresAt: expiresAt })),
            skipDuplicates: true,
          });
          await tx.apiIdempotencyRecord.updateMany({
            where: { scope, keyHash: { in: keys }, expiresAt: { lt: expiresAt } },
            data: { expiresAt, leaseExpiresAt: expiresAt },
          });
          return true;
        });
        if (!active) return apiProblem({
          status: 409, title: "Project language configuration changed",
          detail: "The target language was paused or removed during translation.",
          code: "project_language_configuration_changed", instance: "/api/translate",
        });
        console.warn("[translation] pairing_rejected");
        await keepRenderedEdition();
        return NextResponse.json({
          l_from, l_to, request_url, title, bot, cache_only: true, from_words: texts,
          to_words: texts.map((text, index) => translatedTexts[index] ?? text),
        });
      }
      if (!restored) {
        return apiProblem({
          status: 422, title: "Translation rejected",
          detail: "No translations were saved or words billed. Provider costs may apply.",
          code: forceRetranslate ? "unusable_retranslation" : "unverified_translation_pair",
          instance: "/api/translate",
        });
      }

      const enabledTranslationWebhookEvents = await db.webhookEndpoint.findMany(
        {
          where: {
            projectId: project.id,
            enabled: true,
            eventTypes: {
              hasSome: ["translation.created", "translation.updated"],
            },
          },
          select: { eventTypes: true },
        },
      );
      const enabledTranslationWebhookEventTypes = new Set(
        enabledTranslationWebhookEvents.flatMap(
          (endpoint) => endpoint.eventTypes,
        ),
      );
      const hashesWrittenInTransaction = new Set<string>();

      try {
        const persistenceResult = await db.$transaction(
          async (tx) => {
            if (!(await lockProjectRuntimeConfiguration(tx, project.id))) {
              return { kind: "language_configuration_changed" } as const;
            }

            if (forceRetranslate && !(await canManageProjectForWrite(tx, forceRetranslate.actorId, project.id))) {
              return { kind: "manager_access_revoked" } as const;
            }

            if (forceRetranslate) {
              const currentSettings = await tx.projectSettings.findUnique({ where: { projectId: project.id } });
              if ((currentSettings?.updatedAt.toISOString() ?? null) !== forceRetranslate.settingsVersion ||
                JSON.stringify(urlProviderConfiguration(currentSettings)) !== JSON.stringify(forceRetranslate.providerConfiguration)) {
                return { kind: "stale_url_preview" } as const;
              }
            }

            const currentLanguageConfiguration = await tx.project.findUnique({
              where: { id: project.id },
              select: {
                originalLang: true,
                languages: {
                  where: { isActive: true },
                  select: { langCode: true, automaticTranslation: true },
                },
                settings: {
                  select: { automaticTranslation: true },
                },
              },
            });
            const sourceLanguageStillMatches =
              currentLanguageConfiguration?.originalLang.toLowerCase() ===
              l_from.toLowerCase();
            const targetLanguageStillActive =
              currentLanguageConfiguration?.languages.some(
                (language) =>
                  language.langCode.toLowerCase() === l_to.toLowerCase(),
              ) ?? false;
            if (!sourceLanguageStillMatches || !targetLanguageStillActive) {
              return { kind: "language_configuration_changed" } as const;
            }
            if (
              currentLanguageConfiguration.settings?.automaticTranslation === false ||
              currentLanguageConfiguration.languages.find((language) => language.langCode.toLowerCase() === l_to.toLowerCase())?.automaticTranslation === false
            ) {
              return { kind: "automatic_translation_disabled" } as const;
            }

            if (forceRetranslate) {
              const currentRules = await tx.glossaryRule.findMany({
                where: { projectId: project.id, langFrom: l_from, langTo: l_to },
                select: { id: true, updatedAt: true },
              });
              if (glossaryRuleVersion(currentRules) !== forceRetranslate.glossaryVersion) {
                return { kind: "stale_url_preview" } as const;
              }
              const current = await tx.translation.findMany({
                where: { projectId: project.id, originalHash: { in: [...forceRetranslate.hashes] } },
                include: { contexts: { select: { urlPath: true } } },
              });
              const path = new URL(request_url).pathname;
              if (current.length !== forceRetranslate.hashes.size || current.some((item) =>
                item.updatedAt.toISOString() !== forceRetranslate.versions.get(item.originalHash) ||
                item.isManual || item.workflowStatus !== "MACHINE" ||
                item.contexts.length !== 1 || item.contexts[0].urlPath !== path
              )) {
                return { kind: "stale_url_preview" } as const;
              }
              // One confirmation covers the entire step. A source fallback
              // is safe for new text, but cannot replace an existing translation
              // or justify a success receipt, usage or cache invalidations.
              if (results.some(result => result.originalFallback)) {
                return { kind: "unusable_retranslation" } as const;
              }
            }

            // The provider ran outside the project lock. Keep intervening
            // edits, and never replace a saved translation with the source
            // fallback, even after a glossary change or a concurrent write.
            const currentTranslations = await tx.translation.findMany({
              where: {
                projectId: project.id,
                originalHash: { in: pendingTranslations.map((item) => item.hash) },
              },
              select: { originalHash: true, translatedText: true, isManual: true },
            });
            const currentByHash = new Map(currentTranslations.map(row => [row.originalHash, row]));
            for (const [resultIndex, item] of pendingTranslations.entries()) {
              const current = currentByHash.get(item.hash);
              if (current && (current.isManual || results[resultIndex].originalFallback)) {
                translatedWords -= item.wordCount;
                if (current.isManual) manualWords += item.wordCount;
                else cachedWords += item.wordCount;
                translatedTexts[item.index] = current.translatedText;
                continue;
              }
              const translated = restored[resultIndex];

              assertPostgresTextFields(
                {
                  originalText: texts[item.index],
                  translatedText: translated,
                  langFrom: l_from,
                  langTo: l_to,
                },
                {
                  boundary: "translation_persistence",
                  index: item.index,
                },
              );

              translatedTexts[item.index] = translated;

              const existedBefore =
                cachedByHash.has(item.hash) ||
                hashesWrittenInTransaction.has(item.hash);
              const existingTranslation = cachedByHash.get(item.hash);
              const saved = await tx.translation.upsert({
                where: {
                  projectId_originalHash: {
                    projectId: project.id,
                    originalHash: item.hash,
                  },
                },
                create: {
                  projectId: project.id,
                  originalHash: item.hash,
                  originalText: texts[item.index],
                  translatedText: translated,
                  langFrom: l_from,
                  langTo: l_to,
                  wordCount: item.wordCount,
                  source:
                    providerName === "deepl"
                      ? "DEEPL"
                      : providerName === "mock"
                        ? "MOCK"
                        : "OPENAI",
                },
                update: {
                  translatedText: translated,
                  updatedAt: new Date(),
                  wordCount: item.wordCount,
                  isManual: false,
                  source:
                    providerName === "deepl"
                      ? "DEEPL"
                      : providerName === "mock"
                        ? "MOCK"
                        : "OPENAI",
                  ...(existingTranslation
                    ? resetTranslationWorkflowAfterContentEdit({
                        workflowStatus: existingTranslation.workflowStatus,
                        assignedToId: existingTranslation.assignedToId,
                      })
                    : {}),
                },
              });
              currentByHash.set(item.hash, saved);
              hashesWrittenInTransaction.add(item.hash);

              const eventType = existedBefore
                ? "translation.updated"
                : "translation.created";

              if (enabledTranslationWebhookEventTypes.has(eventType)) {
                await queueProjectWebhookEvent(
                  {
                    projectId: project.id,
                    eventType,
                    payload: {
                      type: eventType,
                      translationId: saved.id,
                      originalText: saved.originalText,
                      translatedText: saved.translatedText,
                      langFrom: saved.langFrom,
                      langTo: saved.langTo,
                      requestUrl: request_url || null,
                    },
                  },
                  tx,
                );
              }
            }

            if (forceRetranslate && pendingTranslations.length > 0) {
              await tx.urlCacheInvalidation.createMany({ data: pendingTranslations.map((item) => ({
                projectId: project.id,
                urlPath: new URL(request_url).pathname,
                cacheKey: encodeWordpressCacheInvalidationKey(l_from, l_to, texts[item.index]),
              })) });
            }


            if (translatedWords > 0) await incrementUsageRecord({
              organizationId: project.organizationId,
              projectId: project.id,
              words: translatedWords,
              month: currentMonth,
              tx,
            });

            await recordTranslationBatch(
              {
                organizationId: project.organizationId,
                projectId: project.id,
                langFrom: l_from,
                langTo: l_to,
                requestUrl: request_url || null,
                provider: providerName,
                totalWords,
                cachedWords,
                manualWords,
                glossaryWords,
                translatedWords,
              },
              tx,
            );

            if (hashesWrittenInTransaction.size > 0) {
              await appendProjectAuditEvent(tx, {
                projectId: project.id,
                actorUserId: forceRetranslate?.actorId ?? null,
                action: forceRetranslate ? "translation.url_retranslated" : "translation.machine_saved",
                category: "translation",
                metadata: { count: hashesWrittenInTransaction.size, source: forceRetranslate ? "manager" : "api_key" },
              });
            }

            if (forceRetranslate?.receipt) {
              await tx.urlOperationReceipt.create({ data: {
                id: forceRetranslate.receipt.id,
                projectId: forceRetranslate.receipt.projectId,
                originatingOrganizationId: project.organizationId,
                urlId: forceRetranslate.receipt.urlId,
                actorId: forceRetranslate.receipt.actorId,
                urlPath: forceRetranslate.receipt.urlPath,
                langTo: forceRetranslate.receipt.langTo,
                billedWords: translatedWords,
                segmentCount: pendingTranslations.length,
                totalEligibleSegments: forceRetranslate.receipt.totalEligibleSegments,
                remainingSegments: forceRetranslate.receipt.remainingSegments,
                nextAfterId: forceRetranslate.receipt.nextAfterId,
              } });
            }

            if (!forceRetranslate) await upsertTranslatedUrlHit({
              projectId: project.id,
              langTo: l_to,
              requestUrl: request_url || null,
              wordCount: totalWords,
              tx,
            });

            if (!forceRetranslate) await recordTranslationContexts(tx, {
              projectId: project.id,
              domain: project.domain,
              requestUrl: request_url,
              langFrom: l_from,
              langTo: l_to,
              hashes,
            });
            await recordTranslationTypes(tx, {
              projectId: project.id,
              langFrom: l_from,
              langTo: l_to,
              hashes,
              words,
            });
            return { kind: "persisted" } as const;
          },
          {
            maxWait: 5_000,
            timeout: 30_000,
          },
        );

        if (persistenceResult.kind === "language_configuration_changed") {
          return apiProblem({
            status: 409,
            title: "Project language configuration changed",
            detail:
              "The project's source or target language changed while translation was in progress. Retry with the current runtime configuration.",
            code: "project_language_configuration_changed",
            instance: "/api/translate",
          });
        }
        if (persistenceResult.kind === "manager_access_revoked") {
          return apiProblem({ status: 409, title: "Manager access revoked", detail: "Manager access changed after provider dispatch. No result was stored; provider cost may have occurred.", code: "manager_access_revoked_during_provider_work", instance: "/api/translate" });
        }
        if (persistenceResult.kind === "automatic_translation_disabled") {
          return apiProblem({
            status: 409,
            title: "Automatic translation disabled",
            detail:
              "Automatic translation was disabled while provider work was in progress. No translation data was stored.",
            code: "automatic_translation_disabled_during_request",
            instance: "/api/translate",
          });
        }
        if (persistenceResult.kind === "unusable_retranslation") {
          return apiProblem({
            status: 422, title: "Retranslation rejected",
            detail: "Existing translations were retained. No words were billed. Provider costs may apply.",
            code: "unusable_retranslation", instance: "/api/translate",
          });
        }
        if (persistenceResult.kind === "stale_url_preview") {
          return apiProblem({ status: 409, title: "URL preview expired", detail: "Translation or URL context changed during provider work. No result was stored; provider cost may have occurred.", code: "stale_url_preview", instance: "/api/translate" });
        }
      } catch (error) {
        if (error instanceof OfferQuotaExceeded) {
          await maybeSendQuotaAlerts({
            organizationId: project.organizationId, organizationName: project.organization.name,
            month: currentMonth, thresholds: [100], wordsUsed: error.used, wordsLimit: error.limit,
            signal: AbortSignal.timeout(5_000),
          });
          return apiProblem({ status: 402, title: "Quota exhausted", detail: "Monatliches Wortlimit erreicht",
            code: "quota_exhausted", instance: "/api/translate", extensions: { used: error.used, limit: error.limit } });
        }
        // The provider completed successfully before persistence began. Keep
        // the velocity charge even when persistence fails: the paid upstream
        // work is real, and refunding it would make retry loops bypass the
        // spend guard.
        throw error;
      }

      // Keep trial evidence separate from cache hits, mixed chains and
      // unsuccessful transactions. A rejected script or intervening manual
      // edit also means we did not commit the full set of model results.
      if (process.env.VERCEL_ENV === "production" && !forceRetranslate &&
          translatedWords > 0 && hashesWrittenInTransaction.size > 0 &&
          lunaResults > 0 && lunaResults === dispatches &&
          pendingTranslations.every((item, index) =>
            hashesWrittenInTransaction.has(item.hash) && !results[index].originalFallback)) {
        console.info("[translation] luna_fresh_committed");
      }

      // The increment just applied may have crossed the 90% warning line —
      // alert the org owner once (#148). A no-op (no DB/email) unless a
      // threshold was actually crossed by this request.
      await maybeSendQuotaAlerts({
        organizationId: project.organizationId,
        organizationName: project.organization.name,
        month: currentMonth,
        thresholds: crossedQuotaThresholds(
          wordsUsedThisMonth,
          wordsUsedThisMonth + translatedWords,
          wordsLimit,
        ),
        wordsUsed: wordsUsedThisMonth + translatedWords,
        wordsLimit,
        signal: AbortSignal.timeout(5_000),
      });
      // Only accepted, persisted fresh usage can trigger a paid change. Billing
      // reconciliation has its own durable claim and must not fail translation.
      try {
        if (translatedWords > 0) await maybeAutoUpgradeAfterUsage(project.organizationId, currentMonth);
      } catch (error) {
        console.error("[auto-upgrade] usage producer failed", error);
      }
    }

    await keepRenderedEdition();

    // 8. Fallback for bots or empty untranslated strings.
    pendingTranslations.forEach((item) => {
      if (!translatedTexts[item.index]) {
        translatedTexts[item.index] = texts[item.index];
      }
    });

    if (pendingTranslations.length === 0 || !canCreateFreshTranslations) {
      const languageStillActive = await db.$transaction(async (tx) => {
        const languageConfigurationIsCurrent =
          await lockAndValidateProjectLanguageWrite(tx, {
            projectId: project.id,
            sourceLanguages: [l_from],
            targetLanguages: [l_to],
          });
        if (!languageConfigurationIsCurrent) {
          return false;
        }

        // WordPress also marks human cache-only loads as OTHER. Context is an
        // observed segment/path association, independent of human analytics.
        await recordTranslationContexts(tx, {
          projectId: project.id,
          domain: project.domain,
          requestUrl: request_url,
          langFrom: l_from,
          langTo: l_to,
          hashes,
        });
        await recordTranslationTypes(tx, {
          projectId: project.id,
          langFrom: l_from,
          langTo: l_to,
          hashes,
          words,
        });
        if (isBot) return true;

        await recordTranslationBatch(
          {
            organizationId: project.organizationId,
            projectId: project.id,
            langFrom: l_from,
            langTo: l_to,
            requestUrl: request_url || null,
            provider: providerName,
            totalWords,
            cachedWords,
            manualWords,
            glossaryWords,
            translatedWords,
          },
          tx,
        );
        if (!forceRetranslate) await upsertTranslatedUrlHit({
          projectId: project.id,
          langTo: l_to,
          requestUrl: request_url || null,
          wordCount: totalWords,
          tx,
        });
        return true;
      });
      if (!languageStillActive) {
        return apiProblem({ status: 409, title: "Project language configuration changed", detail: "The target language was paused or removed while this request was prepared.", code: "project_language_configuration_changed", instance: "/api/translate" });
      }
    }

    // A mixed response with paid results must not release the client's
    // spend ticket or pause warming for unrelated work. A null keeps the
    // position intact and is skipped by clients checking isset/is_string.
    const mixed = withheld.size > 0 && translatedWords > 0;

    // 9. Return the drop-in-compatible response format.
    return NextResponse.json({
      l_from,
      l_to,
      request_url,
      title,
      bot,
      cache_only: !canCreateFreshTranslations || (withheld.size > 0 && !mixed),
      from_words: texts,
      to_words: mixed ? translatedTexts.map((value, i) => withheld.has(i) ? null : value) : translatedTexts,
      ...(mixed ? { unresolved_indices: [...withheld].sort((a, b) => a - b) } : {}),
    });
  } catch (error) {
    if (error instanceof AiBudgetError) {
      const german = req.headers.get("accept-language")?.toLowerCase().startsWith("de") ?? false;
      const details: Record<string, [string, string]> = {
        budget_unapproved: ["KI-Budget fehlt. Eine Workspace-Inhaberin oder ein Workspace-Inhaber muss Organisation und Projekt freigeben.", "AI budget missing. A workspace owner must approve both organization and project."],
        budget_exhausted: ["Das freigegebene KI-Budget reicht für diesen Aufruf nicht aus.", "The approved AI budget has insufficient headroom for this call."],
        model_not_approved: ["Anbieter oder Modell ist nicht freigegeben. Auch Fallback-Modelle benötigen eine eigene Freigabe.", "Provider or model is not approved. Fallback models also need approval."],
        price_stale: ["Die Preisobergrenze ist abgelaufen. Bitte eine neue Freigabe einholen.", "The price ceiling has expired. Request a new approval."],
        spend_already_dispatched: ["Dieser Auftrag hat bereits einen Anbieter erreicht. Bitte den Abrechnungsstatus prüfen, bevor er wiederholt wird.", "This request has already reached a provider. Check settlement before retrying."],
      };
      return apiProblem({
        status: error.code === "budget_unavailable" ? 503 : 409,
        title: german ? "KI-Ausgabe gesperrt" : "AI spend blocked",
        detail: (details[error.code] ?? ["KI-Ausgabe gesperrt. Bitte Budget und Anbieterpreis prüfen.", "AI spend blocked. Check the budget and provider price ceiling."])[german ? 0 : 1],
        code: error.code,
        instance: "/api/translate",
      });
    }
    if (error instanceof TranslationRecoveryOversize) {
      return apiProblem({
        status: 422, title: "Translation request too large",
        detail: "Split this request into smaller batches.", code: "velocity_request_too_large",
        instance: "/api/translate",
      });
    }
    if (error instanceof TranslationRecoveryLimit) {
      return apiProblem({
        status: 429, title: "Translation temporarily paused",
        detail: "Please retry later.", code: "translation_recovery_limit",
        instance: "/api/translate", extensions: { retry_after: error.retryAfter },
        headers: { "Retry-After": String(error.retryAfter) },
      });
    }
    if (error instanceof TranslationCountMismatchDeadlineError) {
      reportFailure = true;
      return apiProblem({
        status: 503,
        title: "Translation temporarily unavailable",
        detail: error.message,
        code: "translation_count_mismatch_deadline",
        instance: "/api/translate",
      });
    }
    reportFailure = true;
    console.error("[/api/translate] Fehler:", error);
    return apiProblem({
      status: 500,
      title: "Internal server error",
      detail: "Interner Server-Fehler",
      code: "internal_error",
      instance: "/api/translate",
    });
  } finally {
    if (reportFailure && process.env.VERCEL_ENV === "production") {
      await recordTranslationFailure(sendTranslationFailureAlert);
    }
  }
}

const translateIdempotencyStore = new PrismaApiIdempotencyStore();
const TRANSLATION_DEADLINE_IDEMPOTENCY_RETENTION_MS = 60_000;

function translateIdempotencyResponseRetentionMs(response: StoredApiResponse) {
  const responseCode =
    response.body &&
    typeof response.body === "object" &&
    !Array.isArray(response.body) &&
    typeof (response.body as { code?: unknown }).code === "string"
      ? (response.body as { code: string }).code
      : null;
  if (
    response.status === 503 &&
    responseCode === "translation_count_mismatch_deadline"
  ) {
    return TRANSLATION_DEADLINE_IDEMPOTENCY_RETENTION_MS;
  }

  if (response.status !== 429) {
    return API_IDEMPOTENCY_RETENTION_MS;
  }

  const parsedRetryAfter = Number(response.headers["retry-after"]);
  const retryAfterSeconds =
    Number.isInteger(parsedRetryAfter) && parsedRetryAfter > 0
      ? Math.min(parsedRetryAfter, 3_600)
      : 60;
  return retryAfterSeconds * 1_000;
}

async function captureApiResponse(
  response: NextResponse,
): Promise<StoredApiResponse> {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  let body: unknown = text;

  if (contentType.includes("json")) {
    body = text ? (JSON.parse(text) as unknown) : null;
  }

  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body,
  };
}

function restoreApiResponse(response: StoredApiResponse) {
  const headers = new Headers(response.headers);
  const contentType = headers.get("content-type") ?? "";
  const body =
    response.body === null
      ? null
      : contentType.includes("json")
        ? JSON.stringify(response.body)
        : typeof response.body === "string"
          ? response.body
          : JSON.stringify(response.body);

  return new NextResponse(body, { status: response.status, headers });
}

export async function POST(req: NextRequest) {
  try {
    // 1. Extract API key – support both query param AND Bearer header.
    const { searchParams } = new URL(req.url);
    const queryApiKey = searchParams.get("api_key");
    const authHeader = req.headers.get("Authorization");
    const bearerKey = authHeader?.startsWith("Bearer ")
      ? authHeader.substring(7)
      : null;
    const rawKey = queryApiKey ?? bearerKey;

    if (!rawKey) {
      return apiProblem({
        status: 401,
        title: "Authentication required",
        detail:
          "API-Key fehlt. Nutze ?api_key=dg_live_... oder Authorization: Bearer ...",
        code: "missing_api_key",
        instance: "/api/translate",
      });
    }

    const apiKeyRecord = await validateApiKey(rawKey);
    if (!apiKeyRecord) {
      return apiProblem({
        status: 401,
        title: "Authentication failed",
        detail: "Ungültiger oder abgelaufener API-Key",
        code: "invalid_api_key",
        instance: "/api/translate",
      });
    }

    const rawIdempotencyKey = req.headers.get("Idempotency-Key");
    if (rawIdempotencyKey === null) {
      return executeAuthenticatedTranslateRequest(req, apiKeyRecord);
    }

    const idempotencyKey = rawIdempotencyKey.trim();
    if (!validateApiIdempotencyKey(idempotencyKey)) {
      return validationProblem({
        detail: "Idempotency-Key muss zwischen 1 und 255 Zeichen lang sein.",
        instance: "/api/translate",
        errors: {
          "Idempotency-Key": ["Zwischen 1 und 255 Zeichen erforderlich."],
        },
      });
    }

    let parsedBody: unknown;
    try {
      parsedBody = await req.json();
    } catch {
      return validationProblem({
        detail: "Der Request-Body muss gültiges JSON enthalten.",
        instance: "/api/translate",
        errors: { body: ["Ungültiges JSON"] },
      });
    }

    // The atomic claim happens before request rate limits, cache analytics,
    // quota/velocity reservations, provider calls, usage, or webhooks. Only the
    // winning request executes that complete side-effect pipeline.
    const idempotencyScope = `${apiKeyRecord.id}:POST:/api/translate`;
    const result = await executeIdempotently({
      scope: idempotencyScope,
      key: idempotencyKey,
      requestBody: parsedBody,
      store: translateIdempotencyStore,
      responseRetentionMs: translateIdempotencyResponseRetentionMs,
      // Retry-After bounds transient 429 replay; the classified count-mismatch
      // deadline 503 is retained for only 60 seconds rather than a full day.
      execute: async () =>
        captureApiResponse(
          await executeAuthenticatedTranslateRequest(
            req,
            apiKeyRecord,
            parsedBody,
          ),
        ),
    });

    if (result.kind === "conflict") {
      return apiProblem({
        status: 409,
        title: "Idempotency conflict",
        detail:
          "Dieser Idempotency-Key wurde bereits mit einem anderen Request-Body verwendet.",
        code: "idempotency_conflict",
        instance: "/api/translate",
      });
    }

    if (result.kind === "replayed") {
      reportApiIdempotencyReplay({
        scope: idempotencyScope,
        key: idempotencyKey,
        response: result.response,
        retentionMs: translateIdempotencyResponseRetentionMs(result.response),
      });
    }

    return restoreApiResponse(result.response);
  } catch (error) {
    console.error(
      "[/api/translate] Idempotency/Authentifizierung fehlgeschlagen:",
      error,
    );
    return apiProblem({
      status: 500,
      title: "Internal server error",
      detail: "Interner Server-Fehler",
      code: "internal_error",
      instance: "/api/translate",
    });
  }
}
