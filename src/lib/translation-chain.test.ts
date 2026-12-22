import assert from "node:assert/strict";
import { test } from "node:test";
import { blockPatchSchema } from "./translation-block";

test("a bounded chain names every occurrence and keeps the original block limits for legacy clients", () => {
  const block = Array.from({ length: 118 }, (_, i) => ({
    translationId: "row" + i, expectedText: "previous " + i,
    originalHash: i.toString(16).padStart(32, "0"), expectedUpdatedAt: new Date().toISOString(),
    ...(i === 117 ? { control: true, paths: [] } : { translatedText: "checked " + i }),
  }));
  const order = [...block.map((_, i) => i), 45, 70, 32, 19];
  const base = { path: "/en/flowers/", block };
  const chain = { step: "observe", order, installation: crypto.randomUUID(), context: "8".repeat(64) };
  assert(!blockPatchSchema.safeParse(base).success);
  assert(blockPatchSchema.safeParse({ ...base, chain }).success);
  for (const bad of [[], order.slice(1), [...order, -1], [...order, 118], [...order, ...order, ...order]]) {
    assert(!blockPatchSchema.safeParse({ ...base, chain: { ...chain, order: bad } }).success);
  }
  assert(!blockPatchSchema.safeParse({ ...base, prepare: true, chain }).success);
  assert(!blockPatchSchema.safeParse({ ...base, chain, path: "/en/wp-admin/" }).success);
  assert(!blockPatchSchema.safeParse({ ...base, chain: { ...chain, step: "restore" } }).success);
});

test("every allowed forward payload leaves room for revision references on the return trip", () => {
  const block = Array.from({ length: 128 }, (_, i) => ({
    translationId: "row" + i, expectedText: "a".repeat(665),
    translatedText: "b".repeat(665), originalHash: i.toString(16).padStart(32, "0"),
    expectedUpdatedAt: new Date().toISOString(),
  }));
  const chain = { installation: crypto.randomUUID(), context: "8".repeat(64), order: block.map((_, i) => i) };
  const path = "/en/flowers/";
  const undo = block.map(item => ({ ...item, expectedText: item.translatedText,
    translatedText: item.expectedText, undoRevisionId: "correct2_" + "1".repeat(64) }));
  assert(Buffer.byteLength(JSON.stringify(undo)) > 192 * 1024);
  assert(blockPatchSchema.safeParse({ path, block, chain: { ...chain, step: "edit" } }).success);
  assert(blockPatchSchema.safeParse({ path, block: undo, chain: { ...chain, step: "restore" } }).success);
});
