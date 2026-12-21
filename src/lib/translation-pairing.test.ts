import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGlossaryProtection } from "./glossary";
import { germanToEnglish, prepareTranslationBatch, usableSavedText } from "./translation-pairing";

const rule = { originalTerm: "Milch", translatedTerm: "Milk", caseSensitive: true };
const sentence = "Der kleine Wagen fährt heute nicht mehr über die Brücke.";
const results = (values: string[]) => values.map(text => ({ text }));
function batch(originals: string[], check = true, mock = false) {
  return prepareTranslationBatch(originals.map((text, index) => ({
    index, protection: buildGlossaryProtection(text, [rule]),
  })), originals, check, mock);
}

test("missing, swapped, duplicated, merged and empty segments invalidate the entire batch", () => {
  const { texts, restore } = batch(["Rot", "Blau"]);
  const a = texts[0].replace("Rot", "Red");
  const b = texts[1].replace("Blau", "Blue");
  assert.deepEqual(restore(results([a, b])), ["Red", "Blue"]);
  for (const invalid of [[a], [b, a], [a, a], [a + b, b], [a, b.replace("Blue", "")],
    ["Blue", "Red"], [a, b.slice(1)], [a, b.slice(0, -1)]]) {
    assert.equal(restore(results(invalid)), null);
  }
  assert.equal(restore([{ text: a }, { text: "Blau", originalFallback: true }]), null);
});

test("glossary counts must survive and no unresolved tokens may remain", () => {
  const { texts, restore } = batch(["Milch und Milch", "Wasser"]);
  const a = texts[0].replace("und", "and");
  const b = texts[1].replace("Wasser", "Water");
  assert.deepEqual(restore(results([a, b])), ["Milk and Milk", "Water"]);
  const token = "__DEEPGLOT_GLOSSARY_0__";
  for (const replacement of ["", token + token, "__DEEPGLOT_GLOSSARY_1__"]) {
    assert.equal(restore(results([a.replace(token, replacement), b])), null);
  }
  assert.equal(restore(results([a, b.replace("Water", token)])), null);
  assert.equal(batch(["Wasser"]).restore(results([token])), null);
});

test("untranslated German prose is withheld while names and English copy can match", () => {
  assert.equal(germanToEnglish("de-AT", "EN_GB"), true);
  assert.equal(germanToEnglish("en", "de"), false);
  assert.equal(batch([sentence]).restore(results([sentence])), null);
  const names = ["Anna Winter", "Berlin", "Some plants die in summer and others die in winter.", "Please keep the door open until the bell rings."];
  const bound = batch(names);
  assert.deepEqual(bound.restore(results(bound.texts)), names);
  assert.deepEqual(batch(names, false).texts, names);
  assert.deepEqual(batch(names, true, true).texts, names);
});

test("never suppress manual, imported or reviewed wording on a machine heuristic", () => {
  const row = { originalText: sentence, translatedText: sentence, langFrom: "de", langTo: "en",
    isManual: false, workflowStatus: "MACHINE", source: "OPENAI" };
  assert.equal(usableSavedText(row), false);
  for (const workflowStatus of ["ASSIGNED", "IN_REVIEW"]) {
    assert.equal(usableSavedText({ ...row, workflowStatus, translatedText: "__DEEPGLOT_GLOSSARY_0__" }), false);
  }
  for (const patch of [{ isManual: true }, { source: "MANUAL" }, { source: "IMPORT" },
    { workflowStatus: "APPROVED" }, { langTo: "fr" }, { translatedText: "A different sentence." }]) {
    assert.equal(usableSavedText({ ...row, ...patch }), true);
  }
});

for (const provider of ["openai", "gemini", "deepl", "openrouter", "ollama", "openai-compatible"]) {
  test(`${provider} transports complete DE to EN boundaries across chunks`, async t => {
    const { translateTexts } = await import("./translation");
    const originals = ["Rot", "Milch", "Grün", "Blau", "Gelb"];
    const { texts, restore } = batch(originals);
    const calls: string[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      const body = provider === "deepl" ? null : JSON.parse(String(init.body));
      const items: string[] = provider === "deepl"
        ? new URLSearchParams(String(init.body)).getAll("text")
        : JSON.parse(body.messages?.[1].content ?? body.contents[0].parts[0].text).texts;
      calls.push(items);
      const translations = items.map(text => ({ text: text.replace("Rot", "Red")
        .replace("Grün", "Green").replace("Blau", "Blue").replace("Gelb", "Yellow") }));
      const content = JSON.stringify({ translations });
      if (provider === "deepl") return Response.json({ translations });
      if (provider === "gemini") return Response.json({ candidates: [{ content: { parts: [{ text: content }] } }] });
      return Response.json({ choices: [{ message: { content } }] });
    });
    const output = await translateTexts({ texts, sourceLang: "de", targetLang: "en" }, {
      TRANSLATION_PROVIDER: provider, TRANSLATION_CHUNK_SIZE: "2", TRANSLATION_CHUNK_CONCURRENCY: "1",
      TRANSLATION_FALLBACK_PROVIDERS: provider, TRANSLATION_MODEL: "fixture",
      TRANSLATION_API_KEY: "offline", TRANSLATION_BASE_URL: "https://fixture.invalid",
      OPENAI_API_KEY: "offline", DEEPL_API_KEY: "offline", GEMINI_API_KEY: "offline", OPENROUTER_API_KEY: "offline",
    }, null, { scriptCheckOriginals: originals });
    assert.deepEqual(calls, [texts.slice(0, 2), texts.slice(2, 4), texts.slice(4)]);
    assert.deepEqual(restore(output), ["Red", "Milk", "Green", "Blue", "Yellow"]);
  });
}
