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

test("manager edits and restores one checked block without splitting the delivery", options, async () => {
  const { db, projectId, user, data, events, close } = await fixture();
  const { createRequire } = await import("node:module");
  const load = createRequire(import.meta.url);
  const access = load("@/lib/project-access");
  const auth = load.cache[load.resolve("@/lib/project-access")]!;
  let sessionUser = user.id;
  auth.exports = { ...access, getAuthenticatedUserId: async () => sessionUser };
  try {
    const { PATCH } = load("@/app/api/projects/[projektId]/translations/[translationId]/route");
    const { NextRequest } = load("next/server");
    const path = "/en/flowers/";
    const source = ["Die\u00a0rote", "Blume", "steht", "neben", "dem Haus."];
    const target = ["The\u00a0red", "flower", "stands", "next to", "the house."];
    const before = source.map((s, i) => i === 1 ? target[i] : s);
    const rows = await Promise.all(source.map((s, i) => db.translation.create({ data: {
      ...data(s, before[i]), ...(i === 1 ? {} : { contexts: { create: { urlPath: path } } }),
    } })));
    const block = rows.map((row, i) => ({
      translationId: row.id, originalHash: row.originalHash, expectedUpdatedAt: row.updatedAt.toISOString(),
      expectedText: before[i], ...(i === 1 ? { control: true, paths: [] } : { translatedText: target[i] }),
    }));
    const send = async (items: unknown[], urlPath = path, prepare?: true, anchor = rows[0].id) =>
      PATCH(new NextRequest("https://example.test/", {
        method: "PATCH", body: JSON.stringify({ block: items, path: urlPath, prepare }),
      }), { params: Promise.resolve({ projektId: projectId, translationId: anchor }) });
    const { generateApiKey } = await import("@/lib/api-keys");
    const { GET } = await import("@/app/api/plugin/runtime-config/route");
    const { rawKey, apiKey } = await generateApiKey({ projectId, name: "Fixture" });
    const { domain } = await db.project.findUniqueOrThrow({ where: { id: projectId } });
    const runtime = async (cursor = "0", proof = "", host = domain) => {
      const query = new URLSearchParams({ cache_after: cursor, cache_values: "1",
        cache_blocks: "1", cache_ack: "1", cache_host: host, block_receipt: proof });
      const result = await GET(new NextRequest("https://example.test/?" + query, {
        headers: { authorization: "Bearer " + rawKey },
      }));
      assert.equal(result.status, 200);
      return (await result.json()).cacheInvalidations;
    };
    const readRetired = async (after: string) => {
      const query = new URLSearchParams({ cache_after: after, cache_values: "1",
        cache_blocks: "1", cache_retire: "1", cache_host: domain });
      const result = await GET(new NextRequest("https://example.test/?" + query, {
        headers: { authorization: "Bearer " + rawKey },
      }));
      return (await result.json()).cacheInvalidations;
    };
    const prepare = (items: unknown[]) => send(items, path, true);
    const read = () => Promise.all(rows.map(({ id }) => db.translation.findUniqueOrThrow({ where: { id } })));
    const revisions = () => db.translationContentRevision.findMany({
      where: { translationId: { in: rows.map(r => r.id) } },
    });
    const adjacent = await db.translation.create({ data: data("nebenan", "nearby") });
    assert.equal((await send(block)).status, 409, "an older client cannot receive a block");
    await runtime("0", "", "wrong.example.test");
    assert.equal((await prepare(block)).status, 409);
    await runtime();
    assert.equal((await send([...block, block[0]])).status, 400);
    assert.equal((await send(block, "/en/other/", true)).status, 409);
    assert.equal((await prepare(block.map((v, i) => i === 1 ? { ...v, expectedText: "changed" } : v))).status, 409);
    assert.equal((await prepare(block.map((v, i) => i === 1 ? { ...v, paths: [path] } : v))).status, 409);
    const member = await db.user.create({ data: { email: crypto.randomUUID() + "@example.test" } });
    try {
      await db.projectMember.create({ data: { projectId, userId: member.id, email: member.email!, role: "TRANSLATOR" } });
      sessionUser = member.id;
      assert.equal((await send(block)).status, 403);
    } finally {
      sessionUser = user.id;
      await db.user.delete({ where: { id: member.id } });
    }
    const guarded = await db.translation.update({
      where: { id: rows[1].id }, data: { workflowStatus: "APPROVED" },
    });
    assert.equal((await prepare(block.map((v, i) => i === 1 ?
      { ...v, expectedUpdatedAt: guarded.updatedAt.toISOString() } : v))).status, 409);
    await db.translation.update({
      where: { id: guarded.id }, data: { workflowStatus: "MACHINE", updatedAt: rows[1].updatedAt },
    });
    // The last member has an unexpected second use.
    const extra = { translationId: rows[4].id, urlPath: "/en/other/" };
    await db.translationContext.create({ data: extra });
    assert.equal((await prepare(block)).status, 409);
    await db.translationContext.delete({ where: { translationId_urlPath: extra } });
    const unsafe = "Die Blumen sind im Garten und werden dort täglich gegossen.";
    const withheld = await db.translation.create({ data: {
      ...data(unsafe, unsafe), contexts: { create: { urlPath: path } },
    } });
    assert.equal((await prepare([...block.slice(0, 4), {
      translationId: withheld.id, expectedUpdatedAt: withheld.updatedAt.toISOString(),
      originalHash: withheld.originalHash, expectedText: unsafe, translatedText: "__DGSEG_1__",
    }])).status, 409);
    assert.deepEqual(await db.translation.findUnique({ where: { id: withheld.id } }), withheld);
    assert.deepEqual(await read(), rows);
    assert.deepEqual(await events(), []);
    assert.deepEqual(await revisions(), []);
    assert.equal(await db.translationBatchLog.count({ where: { projectId } }), 0);
    assert.equal((await prepare(block)).status, 200);
    assert.equal((await send(block)).status, 409);
    const prepared = (await runtime()).entries[0];
    assert.deepEqual(prepared.block.members.map((m: { useSource?: boolean; value?: string }, i: number) =>
      m.useSource ? source[i] : m.value), before);
    assert.equal(prepared.block.members[1].value, "flower");
    await runtime(prepared.id, "0".repeat(64));
    assert.equal((await send(block)).status, 409);
    await runtime(prepared.id, prepared.block.receipt);
    const alternate = await generateApiKey({ projectId, name: "Other fixture" });
    assert.equal((await send(block)).status, 409);
    assert.deepEqual((await runtime()).entries, []);
    await db.apiKey.delete({ where: { id: alternate.apiKey.id } });
    const newSite = { runtimeSyncSiteHost: domain + "/other", runtimeSyncApiKeyId: apiKey.id };
    await db.projectSettings.create({ data: { projectId, ...newSite } });
    assert.deepEqual((await runtime("0", "", newSite.runtimeSyncSiteHost)).entries, []);
    await db.projectSettings.delete({ where: { projectId } });
    await runtime(prepared.id, prepared.block.receipt);
    const en = await db.projectLanguage.findFirstOrThrow({ where: { projectId, langCode: "en" } });
    await db.projectLanguage.update({ where: { id: en.id }, data: { isActive: false } });
    const pausePage = { entries: [], skippedTo: prepared.id, pausedGeneration: en.id, hasMore: false };
    assert.deepEqual(await readRetired("0"), pausePage);
    assert.deepEqual(await runtime("0"), pausePage);
    await runtime(prepared.id, prepared.block.receipt);
    await db.projectLanguage.update({ where: { id: en.id }, data: { isActive: true } });
    assert.equal((await send(block)).status, 409, "a suspended client must prove readiness again");
    assert.equal((await runtime()).entries[0].block.receipt, prepared.block.receipt);
    await runtime(prepared.id, prepared.block.receipt);
    assert.equal((await prepare(block)).status, 200);
    assert.equal((await prepare(block.slice(0, 3))).status, 409);
    assert.equal((await events()).length, 1);
    // Last item fails after preceding writes. Nothing must escape the transaction.
    await db.translationContext.create({ data: extra });
    assert.equal((await send(block)).status, 409);
    assert.deepEqual(await revisions(), []);
    assert.deepEqual(await read(), rows);
    await db.translationContext.delete({ where: { translationId_urlPath: extra } });
    const verify = await GET(new NextRequest("https://example.test/?cache_after=0&cache_values=1", {
      headers: { authorization: "Bearer " + rawKey },
    }));
    assert.equal((await verify.json()).cacheInvalidations.blocked, true);
    // Two writers holding the same version, followed by a retry after a lost response.
    const results = await Promise.all([send(block), send(block)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal((await send(block)).status, 409);
    const after = await read();
    assert.deepEqual(after.map(r => r.translatedText), target);
    assert.deepEqual(after[1], rows[1]);
    const first = (await events()).slice(1);
    assert.equal(first.length, 1);
    const { digest } = await import("@/lib/wordpress-block");
    const client = { identity: digest([projectId, apiKey.id, domain]), site: digest([projectId, domain]), synced: false };
    const feed = (items: typeof first) => wordpressCacheEvents(db, projectId, items, true, client);
    assert.deepEqual((await wordpressCacheEvents(db, projectId, first, true)).entries, []);
    assert.deepEqual((await wordpressCacheEvents(db, projectId, first, false, client)).entries, []);
    const middle = { translationId: rows[1].id, urlPath: path };
    await db.translationContext.create({ data: middle });
    const corrected = await feed(first);
    const foreign = { ...middle, urlPath: "/en/elsewhere/" };
    await db.translationContext.create({ data: foreign });
    assert.deepEqual((await feed(first)).entries, []);
    await db.translationContext.delete({ where: { translationId_urlPath: foreign } });
    const legacy = Array.from({ length: 249 }, (_, i) => ({
      ...first[0], id: BigInt(i + 1), urlPath: i < 7 ? "/en/other/#edit=old" + i : "/en/other/",
      cacheKey: encodeWordpressCacheInvalidationKey("de", "en", "Other"),
    }));
    const preceding = await feed([...legacy, ...first.slice(0, 2)]);
    assert.equal(preceding.hasMore, true);
    assert.equal(preceding.entries.length, 249);
    assert.deepEqual(corrected.entries[0].block?.members.map(m => m.value), target);
    assert.equal(corrected.entries[0].urlPath, path);
    await runtime(corrected.entries[0].id, corrected.entries[0].block!.receipt);
    assert.equal(corrected.hasMore, false);
    const history = await revisions();
    assert.equal(history.length, 4);
    const undo = block.map((item, i) => i === 1 ? item : ({
      ...item, expectedUpdatedAt: after[i].updatedAt.toISOString(), translatedText: before[i],
      expectedText: target[i], undoRevisionId: history.find(h => h.translationId === rows[i].id)!.id,
    }));
    assert.equal((await send(undo.slice(0, 4))).status, 409);
    assert.equal((await send(undo.filter((_, i) => i !== 1))).status, 409);
    assert.equal((await send(undo.map((v, i) => i === 4 ? block[4] : v))).status, 400);
    const changedControl = await db.translation.update({
      where: { id: rows[1].id }, data: { translatedText: "bloom" },
    });
    assert.equal((await send(undo)).status, 409);
    assert.deepEqual((await feed(first)).entries, []);
    assert.equal((await send(undo.map((v, i) => i === 1 ? {
      ...v, expectedUpdatedAt: changedControl.updatedAt.toISOString(), expectedText: "bloom",
    } : v))).status, 409);
    await db.translation.update({
      where: { id: rows[1].id }, data: { translatedText: before[1], updatedAt: rows[1].updatedAt },
    });
    assert.deepEqual(await read(), after);
    // ISO representations of the very same instant must verify identically.
    assert.equal((await send(undo.map((v, i) => i === 1 ?
      { ...v, expectedUpdatedAt: v.expectedUpdatedAt.replace("Z", "+00:00") } : v))).status, 200);
    assert.equal((await send(undo)).status, 409);
    const restored = await read();
    assert.deepEqual(restored[1], rows[1]);
    assert.deepEqual(restored.map(r => r.translatedText), before);
    assert.ok(restored.every(r => !r.isManual && r.source === "OPENAI" && r.workflowStatus === "MACHINE"));
    assert.deepEqual(await db.translation.findUnique({ where: { id: adjacent.id } }), adjacent);
    assert.equal((await revisions()).length, 8);
    const all = await events();
    assert.equal(all.length, 3);
    const delayed = await feed(all);
    const last = await feed(all.slice(2));
    assert.equal(delayed.hasMore, true);
    assert.equal(last.hasMore, false);
    for (const page of [delayed, last]) {
      assert.deepEqual(page.entries[0].block?.members.map((m, i) => m.useSource ? source[i] : m.value), before);
    }
    await runtime(last.entries[0].id, last.entries[0].block!.receipt);
    const common = await db.translation.create({
      data: { ...data("Blumen", "flowers"), contexts: { create: [{ urlPath: "/one/" }, { urlPath: "/two/" }] } },
    });
    const guard = { translationId: common.id, expectedUpdatedAt: common.updatedAt.toISOString(),
      originalHash: common.originalHash, expectedText: "flowers", control: true, paths: ["/one/", "/two/"] };
    const single = [{ translationId: withheld.id, expectedUpdatedAt: withheld.updatedAt.toISOString(),
      originalHash: withheld.originalHash, expectedText: unsafe, translatedText: "The flowers are watered every day." }];
    assert.equal((await send([...single, { ...guard, paths: ["/one/"] }], path, true, withheld.id)).status, 409);
    assert.equal((await send([...single, guard], path, true, withheld.id)).status, 200);
    const pre = (await runtime(last.entries[0].id, last.entries[0].block!.receipt)).entries[0];
    assert.equal(pre.block.members[0].useSource, true);
    assert.equal(pre.block.members[0].value, undefined);
    await runtime(pre.id, pre.block.receipt);
    assert.equal((await send([...single, guard], path, undefined, withheld.id)).status, 200);
    const edit = (await runtime(pre.id, pre.block.receipt)).entries[0];
    await runtime(edit.id, edit.block.receipt);
    const revision = await db.translationContentRevision.findFirstOrThrow({ where: { translationId: withheld.id } });
    const edited = await db.translation.findUniqueOrThrow({ where: { id: withheld.id } });
    assert.equal((await send([{ ...single[0], expectedUpdatedAt: edited.updatedAt.toISOString(),
      expectedText: edited.translatedText, translatedText: unsafe, undoRevisionId: revision.id,
    }, guard], path, undefined, withheld.id)).status, 200);
    const returned = (await runtime(edit.id, edit.block.receipt)).entries[0];
    assert.equal(returned.block.members[0].useSource, true);
    assert.ok(!JSON.stringify(returned).includes(unsafe));
    const reviewed = await db.translation.update({
      where: { id: rows[4].id }, data: { workflowStatus: "APPROVED" },
    });
    assert.equal((await feed(first)).entries.length, 1);
    await updateProjectTranslationContent({
      projectId, translationId: reviewed.id, actorUserId: user.id, expectedUpdatedAt: reviewed.updatedAt,
      actor: { canManage: true, projectMemberId: null, langCode: null }, translatedText: "the building.",
    });
    assert.equal((await feed(first)).entries[0].block?.members[4].value, "the building.");
    await db.translation.update({ where: { id: rows[4].id }, data: { translatedText: "x".repeat(8001) } });
    assert.deepEqual((await feed(first)).entries, []);
    await db.translation.update({ where: { id: rows[4].id }, data: { translatedText: "the building." } });
    await db.translationContext.create({ data: foreign });
    const blockedPage = { entries: [], hasMore: false, blocked: true };
    assert.deepEqual(await feed([...first, ...(await events()).slice(-1)]), blockedPage);
    await db.translationContext.delete({ where: { translationId_urlPath: foreign } });
    await db.translation.delete({ where: { id: rows[1].id } });
    const unrelated = (await events()).slice(-1);
    assert.deepEqual(await feed([...first, ...unrelated]), blockedPage);
    await db.projectLanguage.update({ where: { id: en.id }, data: { isActive: false } });
    assert.deepEqual(await readRetired(prepared.id), blockedPage, "a pause alone cannot prove a partial deletion");
    await db.$transaction(tx => recordTranslationCacheInvalidations(tx, projectId, [rows[1]]));
    const tail = (await events()).slice(-1);
    const recovery = await feed([...first, ...tail]);
    assert.deepEqual(recovery, { entries: [], skippedTo: String(first[0].id), hasMore: true });
    assert.equal(recovery.hasMore, true);
    assert.equal((await feed(tail)).entries[0].id, String(tail[0].id));
    // Losing the local cursor after removing English must not starve
    // unrelated French events. Missing members alone are not evidence.
    const orphan = (await events()).filter(e => String(e.id) === returned.id);
    assert.equal(orphan.length, 1);
    const french = await db.translation.create({ data: {
      ...data("Rose", "rose"), langTo: "fr", originalHash: computeTranslationHash("Rose", "de", "fr"),
    } });
    await db.projectLanguage.create({ data: { projectId, langCode: "fr" } });
    await db.$transaction(tx => recordTranslationCacheInvalidations(tx, projectId, [french]));
    const following = (await events()).slice(-1);
    assert.deepEqual(await readRetired(prepared.id), recovery, "a proven deletion may advance while paused");
    assert.equal((await readRetired(String(tail[0].id))).entries[0].targetLang, "fr");
    await db.projectLanguage.update({ where: { id: en.id }, data: { isActive: true } });
    await db.translation.delete({ where: { id: withheld.id } });
    assert.deepEqual(await feed([...orphan, ...following]), blockedPage);
    await db.projectLanguage.deleteMany({ where: { projectId, langCode: "en" } });
    assert.deepEqual(await feed([...orphan, ...following]), blockedPage, "one group member still exists");
    await db.translation.deleteMany({ where: { projectId, langTo: "en" } });
    const retired = { entries: [], skippedTo: returned.id, retired: true, hasMore: true };
    assert.deepEqual(await feed([...orphan, ...following]), retired);
    assert.deepEqual(await feed(orphan), { ...retired, hasMore: false });
    assert.deepEqual(await wordpressCacheEvents(db, projectId, [...orphan, ...following], true), blockedPage);
    assert.deepEqual(await wordpressCacheEvents(db, projectId, orphan, true, { ...client, site: "wrong" }), blockedPage);
    assert.deepEqual(await readRetired(edit.id), retired);
    assert.equal((await readRetired(String(tail[0].id))).entries[0].targetLang, "fr");
    await db.projectLanguage.create({ data: { projectId, langCode: "en" } });
    assert.deepEqual(await feed([...orphan, ...following]), retired, "re-added target is a new generation");
    await db.projectLanguage.updateMany({ where: { projectId, langCode: "en" }, data: { createdAt: new Date(0) } });
    assert.deepEqual(await feed([...orphan, ...following]), blockedPage, "prior generation cannot be skipped");
    // A cold retirement-only request cannot grant manager readiness.
    // Once English is recreated, only a fresh acknowledgement at the exact
    // head may prove readiness without attesting to the deleted values.
    await db.urlCacheInvalidation.deleteMany({ where: { projectId, id: { gt: BigInt(returned.id) } } });
    const { acknowledgedHead } = await import("@/lib/wordpress-block");
    const ready = () => db.$transaction(tx => acknowledgedHead(tx, projectId));
    await runtime(returned.id);
    assert.equal(await ready(), null, "same-generation missing content cannot become ready");
    await db.projectLanguage.updateMany({ where: { projectId, langCode: "en" }, data: { createdAt: new Date() } });
    await runtime(edit.id);
    assert.deepEqual(await readRetired(edit.id), { ...retired, hasMore: false });
    await readRetired(returned.id);
    assert.equal(await ready(), null);
    await runtime(returned.id);
    assert.equal((await ready())?.head?.id, BigInt(returned.id));
    await readRetired("0");
    assert.equal((await ready())?.head?.id, BigInt(returned.id), "control read must preserve the real acknowledgement");
  } finally {
    auth.exports = access;
    await close();
  }
});
