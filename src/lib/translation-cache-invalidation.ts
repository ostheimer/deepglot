import { Prisma } from "@prisma/client";
import { encodeWordpressCacheInvalidationKey } from "@/lib/url-operations";

/** Store only a digest and, for manual edits, a reference to the current value. */
export async function recordTranslationCacheInvalidations(tx: Prisma.TransactionClient,
  projectId: string, rows: ReadonlyArray<{ id: string; originalText: string; langFrom: string; langTo: string }>,
  manualEdit = false) {
  if (!rows.length) return;
  const contexts = await tx.$queryRaw<Array<{ translationId: string; urlPath: string }>>`
    SELECT DISTINCT ON ("translationId") "translationId", "urlPath"
    FROM "TranslationContext"
    WHERE "translationId" IN (${Prisma.join(rows.map((row) => row.id))})
    ORDER BY "translationId", "urlPath"
  `;
  const firstPath = new Map(contexts.map((context) => [context.translationId, context.urlPath]));
  await tx.urlCacheInvalidation.createMany({ data: rows.map((row) => ({
    // Keep v2 digests readable even after rolling back the service. Paths
    // never contain a fragment, and older plugins ignore the path hint.
    projectId, urlPath: (firstPath.get(row.id) ?? "") + (manualEdit ? `#edit=${row.id}` : ""),
    cacheKey: encodeWordpressCacheInvalidationKey(row.langFrom, row.langTo, row.originalText),
  })) });
}
