import assert from "node:assert/strict";
import test from "node:test";
import { encodeWordpressCacheInvalidationKey, wordpressCacheKey } from "./url-operations";
import { wordpressCacheEvents } from "./wordpress-cache-events";

const key = encodeWordpressCacheInvalidationKey("de", "en", "Sample");
const item = { id: BigInt(1), urlPath: "/en/a/#edit=one", cacheKey: key };
const legacy = { id: "1", targetLang: "en", urlPath: "/en/a/", cacheKey: wordpressCacheKey("de", "en", "Sample") };
const saved = {
  isManual: true, id: "one", langFrom: "de", langTo: "en", originalText: "Sample", translatedText: "Updated",
  contexts: [{ urlPath: "/en/a/" }, { urlPath: "/en/b/" }],
};
const noEditions = { projectLanguage: { findFirst: async () => null }, apiIdempotencyRecord: { findMany: async () => [] } };
function fixture(records: typeof saved[]) {
  const findMany = test.mock.fn(async (query: { where: unknown }) => {
    assert.equal((query.where as { projectId: string }).projectId, "current");
    assert.deepEqual((query.where as { id: unknown }).id, { in: ["one"] });
    return records;
  });
  return { db: { translation: { findMany }, ...noEditions } as unknown as Parameters<typeof wordpressCacheEvents>[0], findMany };
}

test("old clients receive only digests, opting in resolves the current edit and multiple paths", async () => {
  const { db, findMany } = fixture([saved]);
  assert.deepEqual(await wordpressCacheEvents(db, "current", [item], false), { entries: [legacy], hasMore: false });
  assert.equal(findMany.mock.callCount(), 0);
  assert.deepEqual(await wordpressCacheEvents(db, "current", [item], true), {
    entries: [{ ...legacy, replacement: { sourceLang: "de", value: "Updated", paths: ["/en/a/", "/en/b/"] } }],
    hasMore: false,
  });
  for (const records of [[], [{ ...saved, originalText: "Different" }], [{ ...saved, langTo: "fr" }]]) {
    assert.deepEqual((await wordpressCacheEvents(fixture(records).db, "current", [item], true)).entries, [legacy]);
  }
});

test("bounded pages never skip or expose references, including mixed older events", async () => {
  const db = { translation: { findMany: async () => [] } } as unknown as Parameters<typeof wordpressCacheEvents>[0];
  const rows = Array.from({ length: 10 }, (_, n) => ({ ...item, id: BigInt(n + 2), urlPath: '/en/a/#edit=' + n }));
  const first = await wordpressCacheEvents(db, "current", [{ ...item, urlPath: "/en/a/" }, ...rows], true);
  assert.equal(first.hasMore, true);
  assert.equal(first.entries.length, 9);
  assert.equal(first.entries.at(-1)?.id, "9");
  assert.deepEqual(first.entries[0], legacy);
  assert.deepEqual((await wordpressCacheEvents(db, "current", rows.slice(8), true)).entries.map(e => e.id), ["10", "11"]);
});

test("repeated large edits fit in a bounded response and resume at the next id", async () => {
  const { db } = fixture([{ ...saved, translatedText: "x".repeat(100_000) }]);
  const rows = Array.from({ length: 250 }, (_, n) => ({ ...item, id: BigInt(n + 1) }));
  const first = await wordpressCacheEvents(db, "current", rows, true);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 1024 * 1024);
  assert.equal(first.hasMore, true);
  assert.equal(first.entries.at(-1)?.id, "10");
  assert.equal((await wordpressCacheEvents(db, "current", rows.slice(10), true)).entries[0].id, "11");
});
