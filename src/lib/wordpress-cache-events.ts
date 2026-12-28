import type { Prisma } from "@prisma/client";
import { decodeWordpressCacheInvalidationKey, wordpressCacheKey } from "./url-operations";

import { editionReader, markReplayed } from "./translation-edition";
import { replayableRestoration } from "./translation-reversal";
import { blockPage, blockPrefix, readManifest, type BlockClient } from "./wordpress-block";
import { resolveImportEvents } from "./wordpress-import-events";

type Event = { id: bigint; urlPath: string; cacheKey: string };

// Keep the existing wire format for older clients. Resolve references at read
// time so replay (including undo) never restores a historical translation.
export async function wordpressCacheEvents(
  db: Pick<Prisma.TransactionClient, "translation" | "$queryRaw" | "apiIdempotencyRecord" | "translationContext" | "projectLanguage">,
  projectId: string,
  rows: Event[],
  withReplacements: boolean,
  client?: BlockClient | null,
) {
  // Only a feed that contains an edition costs a query here.
  const ahead = rows.slice(1).filter(row => readManifest(row)?.edition).map(row => row.id);
  if (ahead.length) await markReplayed(db, projectId, ahead);
  const page = [];
  const imports: bigint[] = [];
  const ids = new Set<string>();
  for (const row of rows.slice(0, 250)) {
    if (row.cacheKey.startsWith(blockPrefix)) break;
    const ref = /#edit=([a-zA-Z0-9_-]+)$/.exec(row.urlPath);
    const translationId = ref && withReplacements ? ref[1] : undefined;
    if (withReplacements && !row.urlPath && decodeWordpressCacheInvalidationKey(row.cacheKey).targetLang) {
      if (ids.size + imports.length >= 8) break;
      imports.push(row.id);
    }
    if (translationId) {
      // Bound the extra reads and response size even for bulk edits.
      if (ids.size + imports.length >= 8 && !ids.has(translationId)) break;
      ids.add(translationId);
    }
    page.push({ translationId, entry: {
      id: row.id.toString(), urlPath: ref ? row.urlPath.slice(0, ref.index) : row.urlPath,
      ...decodeWordpressCacheInvalidationKey(row.cacheKey),
    } });
  }
  const imported = await resolveImportEvents(db, projectId, imports);
  const current = ids.size ? await db.translation.findMany({
    where: { projectId, id: { in: [...ids] }, OR: [
      { isManual: true }, { contentRevisions: { some: { id: { startsWith: "restore1_" } } } },
    ] },
    select: {
      id: true, originalText: true, translatedText: true, langFrom: true, langTo: true,
      isManual: true, source: true, projectId: true, updatedAt: true, assignedToId: true, workflowStatus: true,
      contentRevisions: { where: { id: { startsWith: "restore1_" } }, take: 1, select: { id: true } },
      contexts: { orderBy: [{ lastSeenAt: "desc" }, { urlPath: "asc" }], take: 100, select: { urlPath: true } },
    },
  }) : [];
  const byId = new Map(current.filter(row => row.isManual || replayableRestoration(row)).map(row => [row.id, row]));
  const entries: Array<typeof page[number]["entry"] & {
    block?: Exclude<Awaited<ReturnType<typeof blockPage>>, null | "deleted" | "retired" | { pausedGeneration: string }>["block"];
    replacement?: { sourceLang: string; value: string; paths: string[] };
  }> = [];
  if (rows[0]?.cacheKey.startsWith(blockPrefix)) {
    const whole = client && withReplacements ? await blockPage(db, projectId, rows[0], client) : null;
    // A later deletion or regular edit must remain reachable even after a
    // cold restart. Skip only a superseded, unresolvable page, without any
    // content or success receipt. Never skip a pending head or expose a
    // partial replacement to a legacy reader.
    if (whole && typeof whole === "object" && "pausedGeneration" in whole) {
      return { entries, skippedTo: String(rows[0].id), pausedGeneration: whole.pausedGeneration, hasMore: rows.length > 1 };
    }
    if (whole === "retired") {
      return { entries, skippedTo: String(rows[0].id), retired: true, hasMore: rows.length > 1 };
    }
    if (whole === "deleted" && rows.length > 1) {
      return { entries, hasMore: true, skippedTo: String(rows[0].id) };
    }
    if (!whole || whole === "deleted") return { entries, hasMore: false, blocked: true };
    entries.push(whole);
    return { entries, hasMore: rows.length > 1 };
  }
  // A later edition may have written a text whose earlier single events are
  // read again. They must not bring its text forward to their own position.
  const editable = current.some(row => row.langFrom === "de" && row.langTo === "en") ||
    [...imported.values()].some(row => row.langFrom === "de" && row.langTo === "en");
  const before = editable ? await editionReader(db, projectId, (await db.projectLanguage.findFirst({
    where: { projectId, langCode: "en" }, select: { id: true },
  }))?.id) : undefined;
  let bytes = 0;
  for (const { translationId, entry } of page) {
    const legacy = imported.get(entry.id);
    const row = translationId ? byId.get(translationId) : legacy && {
      ...legacy, contexts: legacy.paths.map(urlPath => ({ urlPath })),
    };
    const earlier = row && row.langFrom === "de" && row.langTo === "en"
      ? await before?.(BigInt(entry.id), row.originalText) : undefined;
    const resolved = row && earlier !== null && row.langTo.toLowerCase() === entry.targetLang &&
      wordpressCacheKey(row.langFrom, row.langTo, row.originalText) === entry.cacheKey
      ? { ...entry, replacement: {
          sourceLang: row.langFrom.toLowerCase(), value: earlier ?? row.translatedText,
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
