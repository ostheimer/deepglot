import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { computeTranslationHash } from "@/lib/translation-hash";

const url = resolveDatabaseUrl();
const local = url && ["localhost", "127.0.0.1"].includes(new URL(url).hostname);

test("DE to EN binds pending texts across cache gaps before persistence and reuse", { skip: !local }, async t => {
  const { db } = await import("@/lib/db");
  const { executeAuthenticatedTranslateRequest } = await import("@/app/api/translate/route");
  const env = process.env;
  process.env = { ...env, TRANSLATION_PROVIDER: "openai", OPENAI_API_KEY: "offline",
    TRANSLATION_FALLBACK_PROVIDERS: "openai", AI_BUDGET_ENFORCEMENT: "off" };
  t.after(() => { process.env = env; });
  const id = crypto.randomUUID();
  const org = await db.organization.create({ data: { name: "Fixture", slug: id } });
  t.after(async () => {
    await db.organization.delete({ where: { id: org.id } });
    await db.$disconnect();
  });
  const project = await db.project.create({ data: {
    id, organizationId: org.id, name: "Fixture", domain: `${id}.example.invalid`, originalLang: "de",
    languages: { create: [{ langCode: "en" }, { langCode: "en-gb" }] }, settings: { create: { translationProvider: "openai" } },
  }, include: { languages: true, settings: true, organization: { include: { subscription: true } } } });
  const row = (originalText: string, translatedText: string, isManual = false) => ({
    projectId: id, originalHash: computeTranslationHash(originalText, "de", "en"),
    originalText, translatedText, langFrom: "de", langTo: "en", isManual,
    source: isManual ? "MANUAL" as const : "OPENAI" as const,
  });
  const manual = "Die kleine Werkstatt ist am ersten Montag im Monat geschlossen.";
  const leaked = "Please enter __DEEPGLOT_GLOSSARY_0__";
  await db.translation.createMany({ data: [row(manual, manual, true), row("Eingang", leaked)] });
  const request = new NextRequest("https://example.invalid/api/translate", { method: "POST" });
  const run = (texts: string[], target = "en") => executeAuthenticatedTranslateRequest(request, { project, id }, {
    l_from: "de", l_to: target, words: texts.map(w => ({ w, t: 0 })),
  });
  let calls = 0;
  let swap = true;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    calls++;
    const batch: string[] = JSON.parse(JSON.parse(String(init.body)).messages[1].content).texts;
    const translations = batch.map(text => ({ text: text.replace("Rot", "Red").replace("Blau", "Blue") }));
    if (swap) translations.reverse();
    return Response.json({ choices: [{ message: { content: JSON.stringify({ translations }) } }] });
  });
  const texts = ["Rot", manual, "Blau"];
  const rejected = await run(texts);
  assert.equal(rejected.status, 422);
  assert.equal(await db.translation.count({ where: { projectId: id } }), 2);
  assert.equal(await db.usageRecord.count({ where: { projectId: id } }), 0);
  assert.equal(calls, 1);
  swap = false;
  const good = await (await run(texts)).json();
  assert.deepEqual(good.to_words, ["Red", manual, "Blue"]);
  assert.equal(good.cache_only, false);
  const mixed = await (await run(["Blau", "Eingang", manual, "Rot"])).json();
  assert.deepEqual(mixed.to_words, ["Blue", "Eingang", manual, "Red"]);
  assert.equal(mixed.cache_only, true, "clients must not cache the unresolved original as translated");
  const regional = await (await run(["Eingang", "Rot"], "en-gb")).json();
  assert.deepEqual(regional.to_words, ["Eingang", "Red"]);
  assert.equal(regional.cache_only, true);
  assert.equal(calls, 2);
  const rows = await db.translation.findMany({ where: { projectId: id } });
  assert.equal(rows.length, 4);
  assert.equal(rows.find(r => r.originalText === "Eingang")?.translatedText, leaked);
  assert.equal(rows.find(r => r.originalText === manual)?.isManual, true);
  assert.equal((await db.usageRecord.aggregate({ where: { projectId: id }, _sum: { words: true } }))._sum.words, 2);
});
