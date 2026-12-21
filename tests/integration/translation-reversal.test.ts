import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { computeTranslationHash } from "@/lib/translation-hash";
import { encodeWordpressCacheInvalidationKey } from "@/lib/url-operations";
import { wordpressCacheEvents } from "@/lib/wordpress-cache-events";
import { updateProjectTranslationContent } from "@/lib/translation-workflow";
import { recordTranslationCacheInvalidations } from "@/lib/translation-cache-invalidation";

function checkClient(
  source: string,
  pages: [Awaited<ReturnType<typeof wordpressCacheEvents>>, string, string[]][],
) {
  const marker = execFileSync(
    "php",
    ["-d", "allow_url_fopen=0", "tests/integration/translation-reversal-client.php"],
    {
      input: JSON.stringify({ source, pages }),
    },
  );
  assert.equal(marker.toString(), "Checked both epochs");
}
const options = { skip: !resolveDatabaseUrl() };
async function fixture() {
  const { db } = await import("@/lib/db");
  const suffix = crypto.randomUUID();
  const user = await db.user.create({ data: { email: suffix + "@example.test" } });
  const org = await db.organization.create({
    data: { name: "Test", slug: suffix, members: { create: { userId: user.id, role: "OWNER" } } },
  });
  const project = await db.project.create({
    data: {
      name: "Test",
      domain: suffix + ".example.test",
      organizationId: org.id,
      originalLang: "de",
      languages: { create: { langCode: "en" } },
    },
  });
  const projectId = project.id;
  const data = (originalText: string, translatedText: string) => ({
    projectId,
    originalText,
    translatedText,
    originalHash: computeTranslationHash(originalText, "de", "en"),
    source: "OPENAI" as const,
    langFrom: "de",
    langTo: "en",
    wordCount: 3,
  });
  const events = () => db.urlCacheInvalidation.findMany({ where: { projectId }, orderBy: { id: "asc" } });
  return {
    db,
    projectId,
    user,
    data,
    events,
    async close() {
      await db.organization.delete({ where: { id: org.id } });
      await db.user.delete({ where: { id: user.id } });
      await db.$disconnect();
    },
  };
}

test(
  "single correction restores machine provenance and replays the live version even across pages",
  options,
  async () => {
    const { db, projectId, user, data, events, close } = await fixture();
    try {
      const paths = ["/en/a/", "/en/b/"];
      const row = await db.translation.create({
        data: {
          ...data("Eine blaue Blume", "A blue flower"),
          contexts: { create: paths.map((urlPath) => ({ urlPath })) },
        },
      });
      const adjacent = await db.translation.create({ data: data("Eine rote Blume", "A red flower") });
      const base = {
        projectId,
        translationId: row.id,
        actorUserId: user.id,
        actor: { canManage: true, projectMemberId: null, langCode: null },
      };
      const forward = {
        ...base,
        translatedText: "One blue flower",
        expectedUpdatedAt: row.updatedAt,
        reversible: { originalHash: row.originalHash, paths },
      };
      const saved = await updateProjectTranslationContent(forward);
      const revision = await db.translationContentRevision.findFirstOrThrow({
        where: { translationId: row.id },
      });
      const first = await events();
      const feed = (rows: typeof first) => wordpressCacheEvents(db, projectId, rows, true);
      const replacement = (value: string) => ({ sourceLang: "de", value, paths });
      const correction = await feed(first);
      assert.deepEqual(correction.entries[0].replacement, replacement(saved.translatedText));
      const undo = {
        ...base,
        expectedUpdatedAt: saved.updatedAt,
        translatedText: row.translatedText,
        undoRevisionId: revision.id,
      };
      const restored = await updateProjectTranslationContent(undo);
      assert.equal(restored.isManual, false);
      assert.equal(restored.source, row.source);
      assert.equal(restored.workflowStatus, row.workflowStatus);
      assert.equal(restored.translatedText, row.translatedText);
      assert.ok(restored.updatedAt > saved.updatedAt);
      const both = await events();
      assert.equal(both.length, 2);
      checkClient(row.originalText, [
        [correction, saved.translatedText, paths],
        [await feed(both.slice(1)), row.translatedText, paths],
      ]);
      checkClient(row.originalText, [
        [await feed(first), row.translatedText, paths],
        [await feed(both.slice(1)), row.translatedText, paths],
      ]);
      for (const page of [first, both.slice(1), both]) {
        for (const event of (await feed(page)).entries)
          assert.deepEqual(event.replacement, replacement(row.translatedText));
      }
      await assert.rejects(updateProjectTranslationContent(undo), { code: "STALE_UPDATE" });
      assert.equal(await db.translationContentRevision.count({ where: { translationId: row.id } }), 2);
      assert.deepEqual(await db.translation.findUnique({ where: { id: adjacent.id } }), adjacent);
    } finally {
      await close();
    }
  },
);

test(
  "cursor zero can only resolve a provable same-transaction human import, never a later recreation",
  options,
  async () => {
    const { db, projectId, data, events, close } = await fixture();
    try {
      const input = { ...data("Etwas Wasser", "Some water"), source: "IMPORT" as const, isManual: true };
      const imported = await db.$transaction(async (tx) => {
        const row = await tx.translation.create({ data: input });
        const others = await tx.translation.createManyAndReturn({
          data: Array.from({ length: 12 }, (_, i) => ({
            ...data("Blatt " + i, "Leaf " + i),
            source: "IMPORT" as const,
            isManual: true,
          })),
        });
        others.sort((a, b) => Number(a.originalText.slice(6)) - Number(b.originalText.slice(6)));
        await recordTranslationCacheInvalidations(tx, projectId, [row, ...others]);
        return row;
      });
      const all = await events();
      const page = await wordpressCacheEvents(db, projectId, all, true);
      assert.equal(page.entries.length, 8);
      assert.equal(page.hasMore, true);
      const tail = await wordpressCacheEvents(db, projectId, all.slice(page.entries.length), true);
      assert.equal(tail.hasMore, false);
      const delivered = [...page.entries, ...tail.entries];
      assert.deepEqual(
        delivered.map((e) => e.id),
        all.map((e) => String(e.id)),
      );
      for (const [i, event] of delivered.entries()) {
        const original = i === 0 ? input.originalText : "Blatt " + (i - 1);
        assert.equal(event.cacheKey, encodeWordpressCacheInvalidationKey("de", "en", original).split(":")[2]);
        assert.equal(event.replacement?.value, i === 0 ? input.translatedText : "Leaf " + (i - 1));
      }
      const two = await wordpressCacheEvents(db, projectId, all.slice(0, 2), true);
      assert.equal(two.hasMore, false);
      checkClient(input.originalText, [[two, input.translatedText, []]]);
      checkClient("Blatt 0", [[two, "Leaf 0", []]]);
      const foreign = await wordpressCacheEvents(db, projectId + "-other", all.slice(0, 2), true);
      assert.ok(foreign.entries.every((e) => !e.replacement));
      const old = all.filter(
        (e) => e.cacheKey === encodeWordpressCacheInvalidationKey("de", "en", input.originalText),
      );
      assert.equal(old[0].urlPath, "");
      const result = () => wordpressCacheEvents(db, projectId, old, true);
      assert.equal((await result()).entries[0].replacement?.value, input.translatedText);
      checkClient(input.originalText, [[await result(), input.translatedText, []]]);
      assert.equal((await wordpressCacheEvents(db, projectId, old, false)).entries[0].replacement, undefined);
      await db.urlCacheInvalidation.create({
        data: {
          projectId,
          urlPath: "",
          cacheKey: old[0].cacheKey.split(":")[2],
        },
      });
      assert.equal((await result()).entries[0].replacement, undefined);
      await db.translation.delete({ where: { id: imported.id } });
      await db.translation.create({ data: input });
      const matching = (await events()).filter((e) => e.cacheKey.endsWith(old[0].cacheKey.split(":")[2]));
      for (const entry of (await wordpressCacheEvents(db, projectId, matching, true)).entries)
        assert.equal(entry.replacement, undefined);
    } finally {
      await close();
    }
  },
);

test(
  "unsafe fallback, protected rows, unverified paths and changed history cannot enter single reversal",
  options,
  async () => {
    const { db, projectId, user, data, events, close } = await fixture();
    try {
      const paths = ["/en/page/"];
      const create = async (text: string, value: string) =>
        db.translation.create({
          data: {
            ...data(text, value),
            contexts: { create: { urlPath: paths[0] } },
          },
        });
      const request = (r: { id: string; updatedAt: Date; originalHash: string }) => ({
        projectId,
        translationId: r.id,
        actorUserId: user.id,
        actor: { canManage: true, projectMemberId: null, langCode: null },
        translatedText: "New English value",
        expectedUpdatedAt: r.updatedAt,
        reversible: { originalHash: r.originalHash, paths },
      });
      const original = "Legen Sie die Kreise auf das Papier und lassen Sie die Farbe trocknen.";
      const pilot = await create(original, original);
      const reject = (args: Parameters<typeof updateProjectTranslationContent>[0]) =>
        assert.rejects(updateProjectTranslationContent(args), { code: "INVALID_TRANSITION" });
      await reject(request(pilot));
      await reject(request(await create("Langer Text", "a".repeat(100_001))));
      for (const path of ["/en/a//b/", "/en/a%2Fb/", "/en/wp-admin/", "/en/../b/"]) {
        const invalid = await db.translation.create({
          data: { ...data("Pfad " + path, "Page"), contexts: { create: { urlPath: path } } },
        });
        await reject({
          ...request(invalid),
          reversible: { originalHash: invalid.originalHash, paths: [path] },
        });
      }
      await reject(request(await create("Ein Feld", "__DEEPGLOT_GLOSSARY_0__")));
      await reject(request(await create("Grüße an %s", "Hello")));
      const row = await create("Ein Blatt Papier", "A sheet of paper");
      const input = request(row);
      await reject({ ...input, reversible: { ...input.reversible, paths: [] } });
      await reject({ ...input, reversible: { ...input.reversible, originalHash: pilot.originalHash } });
      await reject({ ...input, translatedText: "__DGSEG_1__" });
      await assert.rejects(updateProjectTranslationContent({ ...input, actorUserId: undefined }), {
        code: "FORBIDDEN",
      });
      await assert.rejects(updateProjectTranslationContent({ ...input, actorUserId: "revoked" }), {
        code: "NOT_FOUND",
      });
      const rule = await db.glossaryRule.create({
        data: { projectId, langFrom: "de", langTo: "en", originalTerm: "Papier", translatedTerm: "paper" },
      });
      await reject(input);
      await db.glossaryRule.delete({ where: { id: rule.id } });
      for (const patch of [
        { workflowStatus: "APPROVED" as const },
        { isManual: true, source: "MANUAL" as const },
        { source: "IMPORT" as const },
      ]) {
        const protectedRow = await db.translation.update({
          where: { id: row.id },
          data: { isManual: false, source: "OPENAI", workflowStatus: "MACHINE", ...patch },
        });
        await reject(request(protectedRow));
      }
      assert.equal((await events()).length, 0);
      const other = await create("Der grüne Stift", "Green pencil");
      const saved = await updateProjectTranslationContent(request(other));
      const rev = await db.translationContentRevision.findFirstOrThrow({
        where: { translationId: other.id },
      });
      const undo = {
        projectId,
        translationId: other.id,
        actor: input.actor,
        actorUserId: user.id,
        expectedUpdatedAt: saved.updatedAt,
        translatedText: other.translatedText,
        undoRevisionId: rev.id,
      };
      await reject({ ...undo, translatedText: "Another version" });
      await reject({ ...undo, undoRevisionId: "correct1_" + "0".repeat(64) });
      await db.translationContext.create({ data: { translationId: other.id, urlPath: "/en/new/" } });
      await reject(undo);
      await db.translationContext.deleteMany({ where: { translationId: other.id, urlPath: "/en/new/" } });
      const newer = await updateProjectTranslationContent({
        ...undo,
        undoRevisionId: undefined,
        translatedText: "Another version",
      });
      await assert.rejects(updateProjectTranslationContent(undo), { code: "STALE_UPDATE" });
      await reject({ ...undo, expectedUpdatedAt: newer.updatedAt });
      assert.equal(
        (await db.translation.findUniqueOrThrow({ where: { id: other.id } })).translatedText,
        newer.translatedText,
      );
      assert.deepEqual(await db.translation.findUnique({ where: { id: pilot.id } }), pilot);
      assert.equal((await events()).length, 2);
    } finally {
      await close();
    }
  },
);
