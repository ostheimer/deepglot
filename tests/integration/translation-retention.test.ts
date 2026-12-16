import assert from "node:assert/strict";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { computeTranslationHash } from "@/lib/translation-hash";
import { MemoryRateLimitStore, PrismaRateLimitStore } from "@/lib/rate-limit";

const databaseUrl = resolveDatabaseUrl();
const local = databaseUrl && ["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname);

if (local) after(async () => {
  const { db } = await import("@/lib/db");
  await db.$disconnect();
});

for (const scenario of ["glossary", "late machine", "late manual", "only manual"]) {
  test(`regular translation retains the saved text and usage after a ${scenario} change`, { skip: !local }, async t => {
    const { db } = await import("@/lib/db");
    const { executeAuthenticatedTranslateRequest } = await import("@/app/api/translate/route");
    const originalEnv = process.env;
    process.env = { ...originalEnv, VERCEL_ENV: "production", TRANSLATION_PROVIDER: "openai",
      OPENAI_API_KEY: "offline", OPENAI_TRANSLATION_MODEL: "gpt-6-luna", TRANSLATION_FALLBACK_PROVIDERS: "",
      TRANSLATION_RECOVERY_MODE: "regular", TRANSLATION_REGULAR_DAILY_CENTS: "20",
      TRANSLATION_REGULAR_PER_MINUTE: "2", AI_BUDGET_ENFORCEMENT: "off" };
    t.after(() => { process.env = originalEnv; });
    // Isolate deployment-wide limits from other concurrent integration tests.
    const counters = new MemoryRateLimitStore();
    t.mock.method(PrismaRateLimitStore.prototype, "consumeBucket", counters.consumeBucket.bind(counters));
    t.mock.method(PrismaRateLimitStore.prototype, "reserveBucket", counters.reserveBucket.bind(counters));

    const token = crypto.randomUUID();
    const org = await db.organization.create({ data: { name: "Fixture", slug: token } });
    try {
      const project = await db.project.create({ data: {
        id: token, organizationId: org.id, name: "Fixture", domain: `${token}.example.invalid`, originalLang: "en",
        languages: { create: { langCode: "tr" } }, settings: { create: { translationProvider: "openai" } },
      }, include: { languages: true, settings: true, organization: { include: { subscription: true } } } });
      const projectId = project.id;

      const originalText = "Read the guide";
      const translatedText = "Kılavuzu oku";
      const manual = scenario.endsWith("manual");
      const onlyManual = scenario === "only manual";
      const freshWords = onlyManual ? 0 : 2;
      const row = {
        projectId, originalHash: computeTranslationHash(originalText, "en", "tr"),
        originalText, translatedText, langFrom: "en", langTo: "tr", isManual: manual,
        source: manual ? "MANUAL" as const : "OPENAI" as const, updatedAt: new Date("2025-01-01"),
      };
      if (scenario === "glossary") {
        await db.translation.create({ data: row });
        await db.glossaryRule.create({ data: {
          projectId, originalTerm: "guide", translatedTerm: "kılavuz", langFrom: "en", langTo: "tr",
        } });
      }
      let calls = 0;
      t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        if (++calls === 1 && scenario !== "glossary") await db.translation.create({ data: row });
        const batch: string[] = JSON.parse(JSON.parse(String(init.body)).messages[1].content).texts;
        const translations = batch.map(text => ({
          text: text === "Open window" ? "Pencereyi aç" : manual ? "Kılavuzu okuyun" : text + " порталдан",
        }));
        const content = JSON.stringify({ translations });
        return Response.json({ model: "gpt-6-luna", choices: [{ message: { content } }] });
      });
      const request = new NextRequest("https://example.invalid/api/translate", { method: "POST" });
      const response = await executeAuthenticatedTranslateRequest(request, { project, id: token }, {
        l_from: "en", l_to: "tr", request_url: `https://${project.domain}/guide`,
        words: (onlyManual ? [originalText] : ["Open window", originalText]).map(w => ({ w, t: 0 })),
      });
      assert.equal(response.status, 200);
      assert.equal(calls, manual ? 1 : 2);
      assert.deepEqual((await response.json()).to_words, onlyManual ? [translatedText] : ["Pencereyi aç", translatedText]);
      const retained = await db.translation.findFirstOrThrow({ where: { projectId, originalText } });
      assert.equal(retained.translatedText, translatedText);
      assert.deepEqual(retained.updatedAt, row.updatedAt);
      assert.equal(retained.isManual, manual);
      const usage = await db.usageRecord.aggregate({ where: { projectId }, _sum: { words: true } });
      assert.equal(usage._sum.words ?? 0, freshWords);
      const log = await db.translationBatchLog.findFirstOrThrow({ where: { projectId } });
      assert.equal(log.translatedWords, freshWords);
      assert.equal(log.manualWords, manual ? 3 : 0);
      assert.equal(log.cachedWords, manual ? 0 : 3);
    } finally {
      await db.organization.delete({ where: { id: org.id } });
    }
  });
}
