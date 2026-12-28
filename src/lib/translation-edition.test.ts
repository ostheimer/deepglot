import assert from "node:assert/strict";
import test from "node:test";
import { editionChecksum, editionPatchSchema, keepsGlossary, parseEditionReceipts } from "./translation-edition";

test("checksum matches the neutral example agreed with the website side (#446)", () => {
  const first: [string, string] = ["a".repeat(40), " Grüße"];
  const second: [string, string] = ["b".repeat(40), "Öl"];
  // The plugin tests contain the same example and result.
  assert.equal(editionChecksum([first, second, first]), "0c4c7d2ef9c730068e2b43107061e882ec946a387e24c9cfef28e95b92d689d5");
  for (const other of [[first, second], [second, first, first], [first, first, second],
    [["a".repeat(40), "Grüße"], second, first], [["a".repeat(40), " Grüße".normalize("NFD")], second, first]]) {
    assert.notEqual(editionChecksum(other as [string, string][]), editionChecksum([first, second, first]));
  }
});

test("receipts are complete or ignored", () => {
  const entry = "a".repeat(64) + ":39:" + "b".repeat(64);
  assert.deepEqual(parseEditionReceipts(`${entry},${entry}`), [entry, entry]);
  for (const bad of [null, "", entry + ",x", entry.replace(":39:", ":039:"), Array(25).fill(entry).join(",")])
    assert.deepEqual(parseEditionReceipts(bad), []);
});

test("new texts keep every glossary term, only the first letter may adapt", () => {
  const rules = [{ originalTerm: "Kleber", translatedTerm: "glue", caseSensitive: false }];
  assert.equal(keepsGlossary("Kleber auf Kleber", "Glue on glue", rules), true);
  assert.equal(keepsGlossary("Kleber auf Kleber", "Glue on it", rules), false);
  assert.equal(keepsGlossary("Kleber", "Adhesive", rules), false);
  assert.equal(keepsGlossary("Kleber", "GLUE", rules), false);
  // One occurrence cannot serve two rules.
  const both = [...rules, { originalTerm: "Leim", translatedTerm: "Glue", caseSensitive: false }];
  assert.equal(keepsGlossary("Kleber und Leim", "Glue", both), false);
  assert.equal(keepsGlossary("Kleber und Leim", "Glue and glue", both), true);
  // Overlapping terms: the longest first, on both sides.
  const nested = [...rules, { originalTerm: "Sekundenkleber", translatedTerm: "superglue", caseSensitive: false }];
  assert.equal(keepsGlossary("Kleber und Sekundenkleber", "superglue", nested), false);
  assert.equal(keepsGlossary("Kleber und Sekundenkleber", "Glue and superglue", nested), true);
  assert.equal(keepsGlossary("Sekundenkleber", "Superglue", nested), true);
  assert.equal(keepsGlossary("Papier", "Paper", rules), true);
});

test("a page names every text and only its own public path", () => {
  const item = (id: string) => ({ translationId: id, originalHash: "a".repeat(32), expectedText: "Old", translatedText: "New",
    expectedUpdatedAt: "2026-12-28T10:00:00.000Z" });
  const page = { step: "stage", installation: "0c0f5a52-6c4b-4f0e-9a51-0b9cf4f0a001", context: "c".repeat(64),
    path: "/en/flowers/", order: [0, 1, 0], items: [item("one"), item("two")] };
  const ok = (edition: object) => editionPatchSchema.safeParse({ edition }).success;
  assert.equal(ok(page), true);
  assert.equal(ok({ ...page, order: [0, 0] }), false);
  assert.equal(ok({ ...page, order: [0, 1, 2] }), false);
  assert.equal(ok({ ...page, items: [item("one"), item("one")] }), false);
  for (const path of ["/flowers/", "/en/wp-admin/", "/en/a//b/", "/en/a?b=1"]) assert.equal(ok({ ...page, path }), false);
  assert.equal(ok({ ...page, step: "activate" }), false);
  assert.equal(ok({ step: "activate", installation: page.installation, context: page.context, edition: "d".repeat(64) }), true);
});
