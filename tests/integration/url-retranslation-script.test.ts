import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { NextRequest } from "next/server";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { computeTranslationHash } from "@/lib/translation-hash";
import { MemoryRateLimitStore, PrismaRateLimitStore } from "@/lib/rate-limit";

const databaseUrl = resolveDatabaseUrl();
const local = databaseUrl && ["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname);

// The route runs outside a Next request context. Supply only the session
// identity in this test process. All ownership and write checks use the DB.
const load = createRequire(import.meta.url);
let sessionUser: string | null = null;
let manager: typeof import("@/app/api/projects/[projektId]/url-operations/route").POST;
if (local) {
  const access = load("@/lib/project-access");
  const accessModule = load.cache[load.resolve("@/lib/project-access")]!;
  before(() => {
    accessModule.exports = { ...access, getAuthenticatedUserId: async () => sessionUser };
    manager = load("@/app/api/projects/[projektId]/url-operations/route").POST;
  });
  after(async () => {
    accessModule.exports = access;
    const { db } = await import("@/lib/db");
    await db.$disconnect();
  });
}

for (const repair of ["unusable", "accepted", "not admitted"]) {
  test(`confirmed URL retranslation with a repair that is ${repair}`, { skip: !local }, async t => {
    const { db } = await import("@/lib/db");
    const { executeAuthenticatedTranslateRequest } = await import("@/app/api/translate/route");
    const originalEnv = process.env;
    process.env = { ...originalEnv, VERCEL_ENV: "production", TRANSLATION_PROVIDER: "openai",
      OPENAI_API_KEY: "offline", OPENAI_TRANSLATION_MODEL: "gpt-6-luna", TRANSLATION_FALLBACK_PROVIDERS: "",
      TRANSLATION_RECOVERY_MODE: "regular", TRANSLATION_REGULAR_DAILY_CENTS: "20",
      TRANSLATION_REGULAR_PER_MINUTE: repair === "not admitted" ? "1" : "2", AI_BUDGET_ENFORCEMENT: "off" };
    t.after(() => { process.env = originalEnv; });
    // Isolate deployment-wide limits from other concurrent integration tests.
    const counters = new MemoryRateLimitStore();
    t.mock.method(PrismaRateLimitStore.prototype, "consumeBucket", counters.consumeBucket.bind(counters));
    t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", counters.reserveBucket.bind(counters));
    const texts = ["Open window", "Read the guide"];
    const previous = ["Pencereyi aç", "Kılavuzu oku"];
    const replacement = ["Pencereyi açın", "Kılavuzu okuyun"];
    const bad = "Kılavuzu порталдан okuyun";
    const accepted = repair === "accepted";
    const calls: string[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const batch = JSON.parse(JSON.parse(String(init.body)).messages[1].content).texts;
      calls.push(batch);
      const answers = batch.length === 2 ? [replacement[0], bad] : [accepted ? replacement[1] : bad];
      const content = JSON.stringify({ translations: answers.map(text => ({ text })) });
      return Response.json({ model: "gpt-6-luna", choices: [{ message: { content } }] });
    });

    const token = crypto.randomUUID();
    const user = await db.user.create({ data: { email: `${token}@example.invalid` } });
    const org = await db.organization.create({ data: { name: "Fixture", slug: token } });
    try {
      await db.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: "OWNER" } });
      const project = await db.project.create({ data: {
        id: token, organizationId: org.id, name: "Fixture", domain: `${token}.example.invalid`, originalLang: "en",
        languages: { create: { langCode: "tr" } }, settings: { create: { translationProvider: "openai" } },
      }, include: { languages: true, settings: true, organization: { include: { subscription: true } } } });
      const projectId = project.id;
      const urlPath = "/guide";
      const url = await db.translatedUrl.create({ data: { projectId, urlPath, langTo: "tr" } });
      const rows = await Promise.all(texts.map((text, i) => db.translation.create({ data: {
        id: `${token}-${i}`, projectId, originalHash: computeTranslationHash(text, "en", "tr"), originalText: text,
        translatedText: previous[i], langFrom: "en", langTo: "tr", source: "OPENAI",
        contexts: { create: { urlPath } },
      } })));
      const request = new NextRequest("https://example.invalid/api/translate", { method: "POST" });
      const body = { l_from: "en", l_to: "tr", request_url: `https://${project.domain}${urlPath}`,
        words: texts.map(w => ({ w, t: 0 })) };
      sessionUser = user.id;
      const submit = (confirmation?: string) => manager(new NextRequest("https://example.invalid/url-operations", {
        method: "POST", headers: confirmation ? { "Idempotency-Key": confirmation } : {},
        body: JSON.stringify({ action: "retranslate", id: url.id, confirmation }),
      }), { params: Promise.resolve({ projektId: projectId }) });
      const preview = await (await submit()).json();
      assert.equal(preview.billableWords, 5);
      const response = await submit(preview.confirmation);
      const outcome = await response.json();
      const replay = await submit(preview.confirmation);
      assert.equal(replay.status, response.status);
      assert.deepEqual(await replay.json(), outcome);
      const expected = accepted ? replacement : previous;
      const saved = await db.translation.findMany({ where: { projectId }, orderBy: { originalText: "asc" } });
      assert.deepEqual(saved.map(r => r.translatedText), expected);
      if (!accepted) assert.deepEqual(saved.map(r => r.updatedAt), rows.map(r => r.updatedAt));
      assert.equal(response.status, accepted ? 200 : 422);
      assert.equal(outcome.result, accepted ? "completed" : "failed");
      assert.equal(outcome.affectedSegments, accepted ? 2 : 0);
      assert.equal(outcome.billedWords, accepted ? 5 : 0);
      if (!accepted) assert.equal(outcome.error, "unusable_retranslation");
      const state = await db.translatedUrl.findUniqueOrThrow({ where: { id: url.id } });
      assert.equal(state.operationState, outcome.result);
      const receipt = await db.urlOperationReceipt.findUnique({ where: { id: preview.confirmation } });
      assert.equal(receipt?.billedWords ?? null, accepted ? 5 : null);
      const usage = await db.usageRecord.aggregate({ where: { projectId }, _sum: { words: true } });
      assert.equal(usage._sum.words ?? 0, accepted ? 5 : 0);
      assert.equal(await db.urlCacheInvalidation.count({ where: { projectId } }), accepted ? 2 : 0);
      assert.equal(await db.auditEvent.count({ where: { projectId, action: "translation.url_retranslated" } }), accepted ? 1 : 0);
      const readback = await executeAuthenticatedTranslateRequest(request, { project, id: token }, body);
      assert.deepEqual((await readback.json()).to_words, expected);
      assert.deepEqual(calls, repair === "not admitted" ? [texts] : [texts, [texts[1]]]);
    } finally {
      sessionUser = null;
      await db.apiIdempotencyRecord.deleteMany({ where: { scope: `manager:url-operation:${org.id}:${token}:${user.id}` } });
      await db.organization.delete({ where: { id: org.id } });
      await db.user.delete({ where: { id: user.id } });
    }
  });
}
