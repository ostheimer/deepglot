import { Prisma } from "@prisma/client";
import { computeTranslationHash } from "./translation-hash";
import { encodeWordpressCacheInvalidationKey } from "./url-operations";
import { safeValue } from "./translation-reversal";

type Candidate = {
  eventId: string;
  cacheKey: string;
  originalHash: string;
  originalText: string;
  translatedText: string;
  langFrom: string;
  langTo: string;
  paths: string[];
};

// A pathless digest alone is not evidence of an edit. Require the original
// creation transaction on BOTH live tuples and a still pristine human import.
// Never infer provenance from similar timestamps or a recreated translation.
export async function resolveImportEvents(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  projectId: string,
  ids: bigint[],
) {
  const resolved = new Map<string, Candidate>();
  if (!ids.length) return resolved;
  const rows = await db.$queryRaw<Candidate[]>`
    SELECT e.id::text AS "eventId", e."cacheKey", t."originalHash",
           t."originalText", t."translatedText", t."langFrom", t."langTo",
           ARRAY(SELECT c."urlPath" FROM "TranslationContext" c
                 WHERE c."translationId" = t.id ORDER BY c."urlPath" LIMIT 101) AS paths
    FROM "UrlCacheInvalidation" e
    JOIN "Project" p ON p.id = e."projectId"
    JOIN LATERAL (
      SELECT t.id, t."originalHash", t."originalText", t."translatedText", t."langFrom", t."langTo"
      FROM "Translation" t WHERE t."projectId" = p.id AND t.xmin = e.xmin
      AND t."langFrom" = p."originalLang" AND t."langTo" = split_part(e."cacheKey", ':', 2)
      AND t."isManual" AND t.source = 'IMPORT' AND t."createdAt" = t."updatedAt"
      AND t."createdAt" BETWEEN e."createdAt" - interval '1 minute' AND e."createdAt" + interval '1 minute'
      LIMIT 101
    ) t ON true
    JOIN "ProjectLanguage" l ON l."projectId" = p.id AND l."langCode" = t."langTo" AND l."isActive"
    WHERE e."projectId" = ${projectId} AND e.id IN (${Prisma.join(ids)})
      AND e."urlPath" = '' AND e.xmin::text NOT IN ('0','1','2')
      AND NOT EXISTS (SELECT 1 FROM "UrlCacheInvalidation" n WHERE n."projectId" = e."projectId"
                      AND n.id > e.id AND n."cacheKey" IN (e."cacheKey", split_part(e."cacheKey", ':', 3)))
  `;
  // A large import cannot suppress another event on the same cursor page.
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.eventId, (counts.get(row.eventId) ?? 0) + 1);
  const seen = new Set<string>();
  for (const row of rows) {
    if (encodeWordpressCacheInvalidationKey(row.langFrom, row.langTo, row.originalText) !== row.cacheKey)
      continue;
    if (seen.has(row.eventId)) {
      resolved.delete(row.eventId);
      continue;
    }
    seen.add(row.eventId);
    if (
      row.paths.length <= 100 &&
      counts.get(row.eventId)! <= 100 &&
      computeTranslationHash(row.originalText, row.langFrom, row.langTo) === row.originalHash &&
      safeValue(row.originalText, row.translatedText)
    )
      resolved.set(row.eventId, row);
  }
  return resolved;
}
