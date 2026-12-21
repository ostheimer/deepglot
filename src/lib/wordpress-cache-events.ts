import type { Prisma } from "@prisma/client";
import { decodeWordpressCacheInvalidationKey, wordpressCacheKey } from "./url-operations";

type Event = { id: bigint; urlPath: string; cacheKey: string };

// Keep the existing wire format for older clients. Resolve references at read
// time so replay (including undo) never restores a historical translation.
export async function wordpressCacheEvents(
  db: Pick<Prisma.TransactionClient, "translation">,
  projectId: string,
  rows: Event[],
  withReplacements: boolean,
) {
  const page = [];
  const ids = new Set<string>();
  for (const row of rows.slice(0, 250)) {
    const ref = /#edit=([a-zA-Z0-9_-]+)$/.exec(row.urlPath);
    const translationId = ref && withReplacements ? ref[1] : undefined;
    if (translationId) {
      // Bound the extra reads and response size even for bulk edits.
      if (ids.size >= 8 && !ids.has(translationId)) break;
      ids.add(translationId);
    }
    page.push({ translationId, entry: {
      id: row.id.toString(), urlPath: ref ? row.urlPath.slice(0, ref.index) : row.urlPath,
      ...decodeWordpressCacheInvalidationKey(row.cacheKey),
    } });
  }
  const current = ids.size ? await db.translation.findMany({
    where: { projectId, id: { in: [...ids] }, isManual: true },
    select: {
      id: true, originalText: true, translatedText: true, langFrom: true, langTo: true,
      contexts: { orderBy: [{ lastSeenAt: "desc" }, { urlPath: "asc" }], take: 100, select: { urlPath: true } },
    },
  }) : [];
  const byId = new Map(current.map(row => [row.id, row]));
  const entries = [];
  let bytes = 0;
  for (const { translationId, entry } of page) {
    const row = translationId && byId.get(translationId);
    const resolved = row && row.langTo.toLowerCase() === entry.targetLang &&
      wordpressCacheKey(row.langFrom, row.langTo, row.originalText) === entry.cacheKey
      ? { ...entry, replacement: {
          sourceLang: row.langFrom.toLowerCase(), value: row.translatedText,
          paths: row.contexts.map(context => context.urlPath),
        } }
      : entry;
    // Count repeated edits too. Never split a value or advance past an omitted entry.
    bytes += Buffer.byteLength(JSON.stringify(resolved)) + 1;
    if (bytes > 1024 * 1024 && entries.length) break;
    entries.push(resolved);
  }
  return { entries, hasMore: entries.length < rows.length };
}
