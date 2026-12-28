import type { ClientBase } from "pg";
import { editionKey } from "./translation-edition";
import { computeTranslationHash } from "./translation-hash";

type Queryable = Pick<ClientBase, "query">;

export type ArticleGroupOverlap = {
  /** Different texts asked for, and how many of them the project has. */
  texts: number;
  found: number;
  /** Changed by an earlier group: a new edition of the article is refused. */
  written: string[];
  /** Only shown by an earlier group: refused as soon as the edition changes them. */
  shared: string[];
  groups: { event: string; written: number; shared: number }[];
};

/**
 * Do texts of an article already belong to an earlier group? The rule is the
 * one of `blockOverlap`, which refuses an edition: a group may neither change a
 * text of the page nor contain one that the page changes. Events of the
 * article's own editions do not count. Reads only, returns no texts.
 */
export async function findArticleGroupOverlap(
  db: Queryable, projectId: string, path: string, sources: string[],
): Promise<ArticleGroupOverlap> {
  const hashes = [...new Set(sources.map(source => computeTranslationHash(source, "de", "en")))];
  const rows = await db.query<{ id: string }>(
    `SELECT id FROM "Translation" WHERE "projectId" = $1 AND "langFrom" = 'de' AND "langTo" = 'en' AND "originalHash" = ANY($2::text[])`,
    [projectId, hashes]);
  const ids = rows.rows.map(row => row.id);
  // CASE keeps ordinary invalidations, whose path is no JSON, away from the cast.
  const events = await db.query<{ id: string; written: string[]; members: string[] }>(
    `SELECT id::text, written, members FROM (
       SELECT id,
         ARRAY(SELECT jsonb_array_elements_text(plan->'writes') INTERSECT SELECT unnest($3::text[])) AS written,
         ARRAY(SELECT jsonb_array_elements_text(plan->'ids') INTERSECT SELECT unnest($3::text[])) AS members
       FROM (
         SELECT id, CASE WHEN "cacheKey" LIKE 'block1:%' THEN "urlPath"::jsonb END AS plan
         FROM "UrlCacheInvalidation" WHERE "projectId" = $1 AND "cacheKey" <> $2
       ) events WHERE plan IS NOT NULL
     ) hits WHERE cardinality(written) + cardinality(members) > 0 ORDER BY id`,
    [projectId, editionKey(projectId, path), ids]);
  const written = new Set(events.rows.flatMap(event => event.written));
  const shared = new Set(events.rows.flatMap(event => event.members).filter(id => !written.has(id)));
  return {
    texts: hashes.length, found: ids.length, written: [...written].sort(), shared: [...shared].sort(),
    groups: events.rows.map(event => ({ event: event.id, written: event.written.length,
      shared: event.members.filter(id => !event.written.includes(id)).length })),
  };
}

/** 0: no overlap, 1: overlap, 2: incomplete, so the result proves nothing. */
export function overlapExitCode(result: ArticleGroupOverlap): 0 | 1 | 2 {
  if (result.written.length || result.shared.length) return 1;
  return result.texts > 0 && result.found === result.texts ? 0 : 2;
}
