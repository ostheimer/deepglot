import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { computeTranslationHash } from "@/lib/translation-hash";

const path = "/en/article/";
const texts = ["Erster Text", "Zweiter Text", "Dritter Text", "Fremder Text"];
const article = texts.slice(0, 3);

test("finds earlier groups of an article exactly where an edition would be refused", { skip: !resolveDatabaseUrl() }, async t => {
  const { db } = await import("@/lib/db");
  const { blockOverlap } = await import("@/lib/wordpress-block");
  const { editionKey } = await import("@/lib/translation-edition");
  const { findArticleGroupOverlap, overlapExitCode } = await import("@/lib/article-group-overlap");
  const id = crypto.randomUUID();
  const org = await db.organization.create({ data: { name: "Test", slug: id } });
  const folder = mkdtempSync(join(tmpdir(), "overlap-"));
  const pg = new Client({ connectionString: resolveDatabaseUrl() });
  await pg.connect();
  t.after(async () => {
    await pg.end();
    rmSync(folder, { recursive: true });
    await db.organization.delete({ where: { id: org.id } });
    await db.$disconnect();
  });
  const [project, other] = await Promise.all(["a", "b"].map(name => db.project.create({ data: {
    name, domain: `${name}-${id}.example.test`, organizationId: org.id, originalLang: "de" } })));
  const add = async (projectId: string) => Promise.all(texts.map(async originalText => (await db.translation.create({ data: {
    projectId, originalText, translatedText: "x", originalHash: computeTranslationHash(originalText, "de", "en"),
    source: "OPENAI", langFrom: "de", langTo: "en", wordCount: 2 } })).id));
  const ids = await add(project.id);
  const foreign = await add(other.id);
  const publish = (projectId: string, cacheKey: string, plan: object | string) => db.urlCacheInvalidation.create({ data: {
    projectId, cacheKey, urlPath: typeof plan === "string" ? plan : JSON.stringify(plan) } });
  const check = () => findArticleGroupOverlap(pg, project.id, path, [...article, article[0]]);
  const refused = (writes: string[]) => db.$transaction(tx => blockOverlap(tx, project.id, editionKey(project.id, path), writes, ids.slice(0, 3)));

  // Neither ordinary events, foreign groups, other projects nor own editions count.
  await publish(project.id, "a".repeat(40), "/en/article/");
  await publish(project.id, "block1:foreign", { ids: [ids[3]], writes: [ids[3]] });
  await publish(other.id, "block1:other", { ids: foreign, writes: foreign });
  const before = await check();
  assert.equal(overlapExitCode(before), 0);
  assert.equal(before.groupEvents, 1);
  const own = await publish(project.id, editionKey(project.id, path), { ids: ids.slice(0, 3), writes: ids.slice(0, 3) });
  const none = await check();
  const scope = { groupEvents: 2, lastEvent: String(own.id), ownEvents: 1 };
  assert.deepEqual(none, { texts: 3, found: 3, written: [], shared: [], groups: [], ...scope });
  // The path of an earlier page would hide its group: only a deliberate caller gets a clean result.
  assert.equal(overlapExitCode(none), 2);
  assert.equal(overlapExitCode(none, true), 0);
  assert.equal(await refused(ids.slice(0, 3)), false);

  // The other direction, first through the command with its own transaction.
  const sources = join(folder, "sources.json");
  const run = (list: string[], ...more: string[]) => {
    writeFileSync(sources, JSON.stringify(list));
    return spawnSync(process.execPath, ["--import", "tsx", "scripts/article-group-overlap.ts",
      "--project", project.id, "--path", path, "--sources", sources, ...more], { encoding: "utf8" });
  };
  assert.equal(run(article).status, 2);
  assert.equal(run(article, "--own-editions").status, 0);
  assert.equal(run(article, "--path", "en/article").status, 2);
  assert.equal(run([...article, "Unbekannter Text"], "--own-editions").status, 2, "a missing text must not look like a clean result");

  const group = await publish(project.id, "block1:earlier", { ids: [ids[3], ids[0], ids[1]], writes: [ids[3], ids[0]] });
  const hit = await check();
  assert.deepEqual(hit, { texts: 3, found: 3, written: [ids[0]], shared: [ids[1]],
    groups: [{ event: String(group.id), written: 1, shared: 1 }], groupEvents: 3, lastEvent: String(group.id), ownEvents: 1 });
  assert.equal(await refused([ids[2]]), true);
  const output = run(article);
  assert.equal(output.status, 1);
  assert.deepEqual(JSON.parse(output.stdout), hit);
  for (const text of texts) assert.ok(!output.stdout.includes(text) && !output.stderr.includes(text), "output contains a text");

  // A text that the earlier group only shows blocks a change of this text alone.
  await db.urlCacheInvalidation.update({ where: { id: group.id }, data: { urlPath: JSON.stringify({ ids: [ids[3], ids[1]], writes: [ids[3]] }) } });
  const shown = await check();
  assert.deepEqual([shown.written, shown.shared], [[], [ids[1]]]);
  assert.equal(overlapExitCode(shown, true), 1);
  assert.equal(await refused([ids[0], ids[2]]), false);
  assert.equal(await refused([ids[1]]), true);
});
