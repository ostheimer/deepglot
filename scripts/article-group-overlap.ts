/**
 * Read-only: do texts of an article already belong to an earlier group?
 *
 *   node --import tsx scripts/article-group-overlap.ts --project <id> --path /en/article/ --sources <file.json> [--env-file <file>]
 *
 * The file is a JSON array with the German source texts of the article, exactly
 * as stored, with every text: a forgotten one cannot be noticed. Keep it outside the repository. Output: counts and IDs, no texts.
 * `groupEvents` and `lastEvent` show what was compared. If the page already has
 * events of its own, the result only counts with --own-editions.
 * Exit code 0: no overlap, 1: overlap, 2: incomplete or failed.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import dotenv from "dotenv";
import { Client } from "pg";
import { findArticleGroupOverlap, overlapExitCode } from "@/lib/article-group-overlap";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { editionPath } from "@/lib/translation-edition";

async function main() {
  const { values } = parseArgs({ options: { project: { type: "string" }, path: { type: "string" },
    sources: { type: "string" }, "env-file": { type: "string" }, "own-editions": { type: "boolean" } } });
  if (!values.project || !values.path || !values.sources) throw new Error("--project, --path and --sources are required.");
  if (!editionPath.safeParse(values.path).success) throw new Error("--path must be the public path of an English page.");
  const sources: unknown = JSON.parse(readFileSync(values.sources, "utf8"));
  if (!Array.isArray(sources) || !sources.length || !sources.every(source => typeof source === "string")) {
    throw new Error("--sources must be a JSON array of texts.");
  }
  // A named file decides alone, so that a leftover variable cannot redirect the check.
  const connectionString = resolveDatabaseUrl(values["env-file"] ? dotenv.parse(readFileSync(values["env-file"])) : process.env);
  if (!connectionString) throw new Error("No database URL.");
  const db = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await db.connect();
  try {
    await db.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query("SET LOCAL statement_timeout = '30s'");
    const project = await db.query('SELECT 1 FROM "Project" WHERE id = $1', [values.project]);
    if (!project.rowCount) throw new Error("Unknown project.");
    const result = await findArticleGroupOverlap(db, values.project, values.path, sources);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = overlapExitCode(result, values["own-editions"]);
  } finally {
    await db.query("ROLLBACK").catch(() => undefined);
    await db.end();
  }
}

main().catch((error: unknown) => {
  // Database errors may quote values, JSON errors parts of the file.
  const code = (error as { code?: unknown } | null)?.code;
  console.error("Check failed:", error instanceof SyntaxError ? "unreadable JSON" : typeof code === "string" ? code : error instanceof Error ? error.message : "unknown");
  process.exitCode = 2;
});
