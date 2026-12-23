import { Prisma, type UsageRecord, type TranslationBatchLog } from "@prisma/client";

import { getEffectiveWordsLimit } from "./billing-plans";
import { db } from "@/lib/db";
import { assertPostgresTextFields } from "@/lib/postgres-text";

export class OfferQuotaExceeded extends Error {
  constructor(readonly used: number, readonly limit: number) {
    super("Offer quota exceeded");
  }
}

export type TranslationBatchRecordInput = {
  organizationId: string;
  projectId: string;
  langFrom: string;
  langTo: string;
  requestUrl?: string | null;
  provider: string;
  totalWords: number;
  cachedWords: number;
  manualWords: number;
  glossaryWords: number;
  translatedWords: number;
};

export function getUsageMonthKey(date = new Date()) {
  return Number.parseInt(date.toISOString().slice(0, 7).replace("-", ""), 10);
}

async function assertCurrentWorkspace(tx: Prisma.TransactionClient, projectId: string, organizationId: string) {
  // Hold the project row until the write commits. A concurrent transfer must
  // wait, then any request carrying a pre-transfer organization fails closed.
  const rows = await tx.$queryRaw<Array<{ organizationId: string }>>`
    SELECT "organizationId" FROM "Project" WHERE id = ${projectId} FOR SHARE`;
  if (rows[0]?.organizationId !== organizationId) {
    throw new Error("Project workspace changed during the request");
  }
}

export async function incrementUsageRecord({
  organizationId,
  projectId,
  words,
  month = getUsageMonthKey(),
  tx,
}: {
  organizationId: string;
  projectId: string;
  words: number;
  month?: number;
  tx?: Prisma.TransactionClient;
}): Promise<UsageRecord | null> {
  if (words <= 0) {
    return null;
  }

  if (!tx) {
    return db.$transaction((transaction) => incrementUsageRecord({ organizationId, projectId, words, month, tx: transaction }));
  }

  await assertCurrentWorkspace(tx, projectId, organizationId);

  // Serialize charges across projects. Debit only the part above the usual
  // monthly allowance and persist that debit in the usage transaction.
  const [grant] = await tx.$queryRaw<Array<{
    status: "ACTIVE" | "PAST_DUE"; wordsLimit: number; initialWordsRemaining: number;
    initialWordsDebited: number | null; initialWordsMonth: number | null;
  }>>`SELECT status, "wordsLimit", "initialWordsRemaining", "initialWordsDebited", "initialWordsMonth"
      FROM "Subscription" WHERE "organizationId" = ${organizationId}
      AND "initialWordsRemaining" IS NOT NULL FOR UPDATE`;
  if (grant) {
    if (grant.initialWordsMonth && grant.initialWordsMonth > month) throw Error("Stale usage month");
    const aggregate = await tx.usageRecord.aggregate({ where: { organizationId, month }, _sum: { words: true } });
    const used = aggregate._sum.words ?? 0;
    const limit = getEffectiveWordsLimit(grant, month);
    if (used + words > limit) throw new OfferQuotaExceeded(used, limit);
    const prior = grant.initialWordsMonth === month ? grant.initialWordsDebited ?? 0 : 0;
    const debit = Math.min(words, Math.max(0, used + words - grant.wordsLimit - prior));
    if (debit) await tx.subscription.update({ where: { organizationId }, data: {
      initialWordsRemaining: { decrement: debit }, initialWordsMonth: month, initialWordsDebited: prior + debit,
    } });
  }
  const client = tx ?? db;

  return client.usageRecord.upsert({
    where: {
      organizationId_projectId_month: {
        organizationId,
        projectId,
        month,
      },
    },
    create: {
      organizationId,
      projectId,
      month,
      words,
    },
    update: {
      words: {
        increment: words,
      },
    },
  });
}

export async function upsertTranslatedUrlHit({
  projectId,
  langTo,
  requestUrl,
  wordCount,
  tx,
}: {
  projectId: string;
  langTo: string;
  requestUrl?: string | null;
  wordCount: number;
  tx?: Prisma.TransactionClient;
}) {
  assertPostgresTextFields(
    { langTo, requestUrl },
    { boundary: "translated_url_persistence" },
  );

  if (!requestUrl) {
    return null;
  }

  let path: string;
  try {
    path = new URL(requestUrl).pathname || "/";
  } catch {
    return null;
  }

  const client = tx ?? db;

  return client.translatedUrl.upsert({
    where: {
      projectId_urlPath_langTo: {
        projectId,
        urlPath: path,
        langTo,
      },
    },
    create: {
      projectId,
      urlPath: path,
      langTo,
      wordCount,
      requestCount: 1,
      lastSeenAt: new Date(),
    },
    update: {
      wordCount,
      requestCount: {
        increment: 1,
      },
      lastSeenAt: new Date(),
    },
  });
}

export async function recordTranslationBatch(
  input: TranslationBatchRecordInput,
  tx?: Prisma.TransactionClient
): Promise<TranslationBatchLog> {
  assertPostgresTextFields(
    {
      langFrom: input.langFrom,
      langTo: input.langTo,
      requestUrl: input.requestUrl,
      provider: input.provider,
    },
    { boundary: "translation_batch_persistence" },
  );

  const client = tx ?? db;

  if (!tx) return db.$transaction((transaction) => recordTranslationBatch(input, transaction));
  await assertCurrentWorkspace(tx, input.projectId, input.organizationId);

  return client.translationBatchLog.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      langFrom: input.langFrom,
      langTo: input.langTo,
      requestUrl: input.requestUrl ?? null,
      provider: input.provider,
      totalWords: input.totalWords,
      cachedWords: input.cachedWords,
      manualWords: input.manualWords,
      glossaryWords: input.glossaryWords,
      translatedWords: input.translatedWords,
    },
  });
}
