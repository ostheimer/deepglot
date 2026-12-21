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
