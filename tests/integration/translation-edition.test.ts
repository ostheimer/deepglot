import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { resolveDatabaseUrl } from "@/lib/database-url";
import { computeTranslationHash } from "@/lib/translation-hash";

const options = { skip: !resolveDatabaseUrl() };
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const path = "/en/flowers/";
const source = [" Die Rose", "Die Tulpe", "Das Blatt", "Der Kleber", "Am Rand"];
const old = ["The tulip", "The leaf", "The rose", "Take __DEEPGLOT_GLOSSARY_0__", "At the edge"];
const first = ["The rose", "The tulip", "The leaf", "The glue", "At the edge"];
const second = ["A rose", "The tulip", "The leaf", "Some glue", "At the edge"];
const order = [0, 1, 2, 0, 3, 4];
// The leaked placeholder is never shown, the page falls back to the source.
const shownOld = [" The tulip", "The leaf", "The rose", "Der Kleber", "At the edge"];
const shownFirst = [" The rose", ...first.slice(1)];

const provider = (port: number) => ({ translationProvider: "openai-compatible", translationModel: "local-test",
  translationBaseUrl: `http://127.0.0.1:${port}/v1` });

/** A project and an installation that behaves like the plugin. */
async function fixture(t: TestContext) {
  const { db } = await import("@/lib/db");
  const { digest } = await import("@/lib/wordpress-block");
  const { editionPatchSchema, updateEdition } = await import("@/lib/translation-edition");
  const { generateApiKey } = await import("@/lib/api-keys");
  const { GET } = await import("@/app/api/plugin/runtime-config/route");
  const { POST } = await import("@/app/api/translate/route");
  const id = crypto.randomUUID();
  const user = await db.user.create({ data: { email: id + "@example.test" } });
  const org = await db.organization.create({ data: { name: "Test", slug: id, members: { create: { userId: user.id, role: "OWNER" } } } });
  const project = await db.project.create({ data: { name: "Test", domain: id + ".example.test", organizationId: org.id,
    originalLang: "de", languages: { create: { langCode: "en" } } }, include: { languages: true } });
  const projectId = project.id;
  t.after(async () => {
    await db.apiIdempotencyRecord.deleteMany({ where: { OR: [{ scope: { endsWith: projectId } }, { keyHash: digest(projectId) }] } });
    await db.organization.delete({ where: { id: org.id } });
    await db.user.delete({ where: { id: user.id } });
  });
  await db.glossaryRule.create({ data: { projectId, langFrom: "de", langTo: "en", originalTerm: "Kleber", translatedTerm: "glue" } });
  const translations = async () => { for (const [i, originalText] of source.entries()) await db.translation.create({ data: {
    projectId, originalText, translatedText: old[i], originalHash: computeTranslationHash(originalText, "de", "en"),
    source: "OPENAI", langFrom: "de", langTo: "en", wordCount: 2,
    ...(i === 1 ? { contexts: { create: { urlPath: path } } } : {}),
    ...(i === 4 ? { contexts: { create: [{ urlPath: path }, { urlPath: "/en/other/" }] } } : {}),
  } }); };
  await translations();
  /** The page all following steps are about. */
  let article = { path, source, order };
  const rows = async () => {
    const all = await db.translation.findMany({ where: { projectId } });
    return article.source.map(s => all.find(row => row.originalText === s)!);
  };
  const { rawKey } = await generateApiKey({ projectId, name: "Fixture" });
  let installation = crypto.randomUUID();
  let generation = project.languages[0].id;
  const context = digest("neighbors");
  const state = { cursor: "0", receipt: "", shown: shownOld, copies: new Map<string, string>(), answer: {} as Record<string, string> };
  const key = (index: number) => createHash("sha1").update("de|en|" + article.source[index]).digest("hex");
  type Copy = { id: string; count: number; checksum: string; order: number[]; members: { cacheKey: string; text: string }[] };
  const poll = async (extra: Record<string, string> = {}) => {
    const query = new URLSearchParams({ cache_after: state.cursor, cache_values: "1", cache_host: project.domain, cache_blocks: "1",
      cache_ack: "1", cache_chains: "2", chain_install: sha256(installation), chain_generation: generation,
      block_receipt: state.receipt, cache_editions: "1", edition_receipts: [...state.copies.values()].join(","), ...state.answer, ...extra });
    const response = await GET(new NextRequest("https://example.test/?" + query, { headers: { authorization: "Bearer " + rawKey } }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const store = (copy: Copy) => state.copies.set(copy.id, [copy.id, copy.count,
    digest(copy.order.map(i => [copy.members[i].cacheKey, sha256(copy.members[i].text)]))].join(":"));
  const receive = async () => {
    for (let copy: Copy | undefined; (copy = (await poll()).editions?.copy);) store(copy);
    await poll();
  };
  /** Poll the question, render the page, poll the answer. */
  const render = async (shown = state.shown) => {
    state.answer = {};
    const { chainProbe } = await poll();
    assert.ok(chainProbe, "no question");
    state.answer = { chain_view: digest([chainProbe.nonce, article.order.map(i => [key(i), sha256(shown[i])])]), chain_context: context };
    await poll();
  };
  /** Apply the next event as the plugin does: values and position together. */
  const apply = async (shown: string[]) => {
    state.answer = {};
    const [entry] = (await poll()).cacheInvalidations.entries;
    Object.assign(state, { cursor: entry.id, receipt: entry.block.receipt, shown });
    return entry;
  };
  const send = async (edition: object) => updateEdition(projectId, (await rows())[0].id, user.id,
    editionPatchSchema.parse({ edition: { installation, context, ...edition } }).edition) as Promise<Copy & Record<string, unknown>>;
  const page = async (step: string, target: string[], previous?: string) => {
    const current = await rows();
    return send({ step, path: article.path, order: article.order, previous, items: current.map((row, i) => ({
      translationId: row.id, originalHash: row.originalHash, expectedText: row.translatedText, expectedUpdatedAt: row.updatedAt.toISOString(),
      ...(i === 4 ? { control: true, paths: ["/en/other/", path] } : { translatedText: target[i],
        ...(row.translatedText.includes("__DEEPGLOT") ? { shown: "source" } : {}) }),
    })) });
  };
  const stageBoth = async () => {
    await poll();
    await page("observe", first);
    await render();
    const a = (await page("stage", first)).edition as string;
    const b = (await page("stage", second, a)).edition as string;
    return { a, b };
  };
  const activate = async (edition: string) => {
    await send({ step: "observe", edition });
    await render();
    return send({ step: "activate", edition });
  };
  const denied = (action: Promise<unknown>) => assert.rejects(action, { code: "INVALID_TRANSITION" });
  const translate = async (cursor: string | null, texts = source) => {
    const response = await POST(new NextRequest("https://example.test/api/translate", { method: "POST",
      headers: { authorization: "Bearer " + rawKey, ...(cursor === null ? {} : { "X-Deepglot-Cursor": cursor }) },
      body: JSON.stringify({ l_from: "de", l_to: "en", words: texts.map(w => ({ w, t: 1 })) }) }));
    assert.equal(response.status, 200);
    return response.json();
  };
  /** Continue with another page that has texts of its own. */
  const openArticle = async (next: typeof article, texts: string[]) => {
    article = next;
    for (const [i, originalText] of next.source.entries()) await db.translation.create({ data: {
      projectId, originalText, translatedText: texts[i], originalHash: computeTranslationHash(originalText, "de", "en"),
      source: "OPENAI", langFrom: "de", langTo: "en", wordCount: 2 } });
    Object.assign(state, { shown: texts, answer: {} });
  };
  /** The site was rebuilt: new identifier, no position, no copies. */
  const rebuild = async () => {
    installation = crypto.randomUUID();
    Object.assign(state, { cursor: "0", receipt: "", copies: new Map(), answer: {} });
    await db.apiIdempotencyRecord.updateMany({ where: { keyHash: digest(projectId) }, data: { leaseExpiresAt: new Date(0), expiresAt: new Date(0) } });
  };
  /** English is removed and added again, with new texts. */
  const recreate = async () => {
    const { previewTargetLanguageRemoval, removeTargetLanguage } = await import("@/lib/project-language-removal");
    const preview = await previewTargetLanguageRemoval(db, projectId, "en");
    assert.equal((await removeTargetLanguage(db, projectId, "en", preview!.confirmationToken, user.id)).kind, "removed");
    generation = (await db.projectLanguage.create({ data: { projectId, langCode: "en" } })).id;
    await translations();
    Object.assign(state, { receipt: "", shown: shownOld.with(3, "Der Kleber"), copies: new Map(), answer: {} });
    await db.apiIdempotencyRecord.updateMany({ where: { keyHash: digest(projectId) }, data: { leaseExpiresAt: new Date(0), expiresAt: new Date(0) } });
  };
  return { recreate, rebuild, openArticle, db, projectId, org, user, state, rows, poll, store, receive, render, apply, send, page, stageBoth, activate, denied, translate, digest };
}

test("the first edition waits for durable copies of both, the second for the confirmed first", options, async t => {
  const f = await fixture(t);
  const { a, b } = await f.stageBoth();
  const initial = await f.rows();
  assert.deepEqual(initial.map(row => row.translatedText), old, "staging must stay hidden");
  assert.equal(await f.db.urlCacheInvalidation.count({ where: { projectId: f.projectId } }), 0);

  // Both copies arrive one by one, with a checksum over all occurrences.
  const one = (await f.poll()).editions;
  assert.deepEqual(one.open, [a, b]);
  assert.equal(one.copy.id, a);
  assert.equal(one.copy.count, order.length);
  assert.deepEqual(one.copy.members.map((m: { text: string }) => m.text), shownFirst);
  await f.denied(f.activate(a));
  f.store(one.copy);
  const two = (await f.poll()).editions;
  assert.equal(two.copy.id, b);
  await f.denied(f.send({ step: "observe", edition: a }));
  // A damaged copy has another checksum, a foreign one another name.
  f.state.copies.set(b, `${b}:${order.length}:${"0".repeat(64)}`);
  assert.equal((await f.poll()).editions.copy.id, b);
  await f.denied(f.send({ step: "observe", edition: a }));
  f.store(two.copy);
  assert.equal((await f.poll()).editions.copy, undefined);

  await f.send({ step: "observe", edition: a });
  await f.denied(f.send({ step: "activate", edition: a }));
  await f.render([...shownOld.slice(0, 4), "Changed"]);
  await f.denied(f.send({ step: "activate", edition: a }));
  await f.denied(f.send({ step: "observe", edition: b }));
  // The receipts must still be there at the moment of the switch.
  await f.send({ step: "observe", edition: a });
  await f.render();
  const kept = new Map(f.state.copies);
  f.state.copies.delete(b);
  await f.poll();
  await f.denied(f.send({ step: "activate", edition: a }));
  f.state.copies = kept;
  await f.poll();
  assert.equal((await f.poll({ chain_install: sha256("other") })).editions, undefined, "another installation received a copy");
  await f.denied(f.send({ step: "activate", edition: a }));
  await f.db.apiIdempotencyRecord.updateMany({ where: { scope: "wordpress-chain-presence-v2", keyHash: f.digest(f.projectId) },
    data: { leaseExpiresAt: new Date(0) } });
  await f.poll();
  assert.deepEqual(await f.rows(), initial);

  const both = await Promise.allSettled([f.send({ step: "activate", edition: a }), f.send({ step: "activate", edition: a })]);
  assert.ok(both.every(r => r.status === "fulfilled"));
  assert.equal(await f.db.urlCacheInvalidation.count({ where: { projectId: f.projectId } }), 1);
  const active = await f.rows();
  assert.deepEqual(active.map(row => row.translatedText), first);
  assert.deepEqual(active[4], initial[4], "a control was written");
  assert.equal(await f.db.translationContentRevision.count({ where: { translation: { projectId: f.projectId } } }), 4);

  // Not yet switched on the site: old texts or nothing, never a provider.
  const waiting = await f.translate("0");
  assert.deepEqual(waiting.to_words, [...old.slice(0, 3), "Der Kleber", "At the edge"]);
  assert.equal(waiting.cache_only, true);
  assert.deepEqual((await f.translate(null)).to_words, first);
  // The second edition cannot overtake the unconfirmed first one.
  await f.denied(f.activate(b));
  assert.equal((await f.send({ step: "status", edition: a })).state, "active");

  const entry = await f.apply(shownFirst);
  assert.equal(entry.block.edition, a);
  assert.deepEqual(entry.block.members.map((m: { value: string }) => m.value), first);
  assert.deepEqual((await f.translate(f.state.cursor)).to_words, first);
  await f.poll();
  assert.equal((await f.send({ step: "status", edition: a })).state, "confirmed");
  assert.deepEqual((await f.rows()).map(row => row.translatedText), first, "the second edition followed by itself");
  // An installation that lost its state must not get the replaced text back.
  assert.deepEqual((await f.translate("0")).to_words, source);

  await f.activate(b);
  assert.deepEqual((await f.rows()).map(row => row.translatedText), second);
  assert.deepEqual((await f.translate(f.state.cursor)).to_words, first);
  await f.send({ step: "activate", edition: a });
  assert.deepEqual((await f.rows()).map(row => row.translatedText), second, "a repeated request went back");
  const late = f.state.cursor;
  await f.apply([" A rose", ...second.slice(1)]);
  await f.poll();
  assert.deepEqual((await f.translate(late)).to_words, first, "a reply to an older page mixed editions");
  await f.db.apiIdempotencyRecord.updateMany({ where: { scope: `wordpress-edition-switch-v1:${f.projectId}` }, data: { leaseExpiresAt: new Date(0) } });
  assert.deepEqual((await f.translate(late)).to_words, first);
  assert.deepEqual((await f.translate("0")).to_words, source);
  assert.deepEqual((await f.poll()).editions, { open: [b] });
  assert.equal(await f.db.usageRecord.count({ where: { projectId: f.projectId } }), 0, "a provider was used");
});

test("changed texts, contexts, rules and copies keep the old state", options, async t => {
  const f = await fixture(t);
  await f.poll();
  await f.page("observe", first);
  await f.render();
  await f.denied(f.page("stage", first.with(3, "The adhesive")));
  await f.denied(f.page("stage", first.with(3, "The __DEEPGLOT_GLOSSARY_0__")));
  await f.denied(f.page("stage", old.with(3, "Take __DEEPGLOT_GLOSSARY_0__")));
  await f.denied(f.page("stage", second, "e".repeat(64)));
  const { a, b } = await f.stageBoth();
  assert.deepEqual([(await f.page("stage", first)).edition, (await f.page("stage", second, a)).edition], [a, b], "repetition");
  await f.receive();
  const ready = async () => { await f.send({ step: "observe", edition: a }); await f.render(); };
  await ready();
  const activate = () => f.send({ step: "activate", edition: a });
  const initial = await f.rows();
  const [row] = initial;
  const put = (data: object) => f.db.translation.update({ where: { id: row.id }, data: { updatedAt: row.updatedAt, ...data } });
  for (const [change, undo] of [
    [{ translatedText: "Other" }, { translatedText: old[0] }],
    [{ isManual: true, source: "MANUAL" }, { isManual: false, source: "OPENAI" }],
    [{ workflowStatus: "APPROVED" }, { workflowStatus: "MACHINE" }],
    [{ updatedAt: new Date() }, {}],
  ]) {
    await put(change);
    await f.denied(activate());
    await put(undo);
  }
  const elsewhere = { translationId: row.id, urlPath: "/en/other/" };
  await f.db.translationContext.create({ data: elsewhere });
  await f.denied(activate());
  await f.db.translationContext.deleteMany({ where: elsewhere });
  const rule = await f.db.glossaryRule.create({ data: { projectId: f.projectId, langFrom: "de", langTo: "en", originalTerm: "Rose", translatedTerm: "peony" } });
  await f.denied(activate());
  await f.db.glossaryRule.delete({ where: { id: rule.id } });
  const copy = await f.db.apiIdempotencyRecord.findFirstOrThrow({ where: { keyHash: b } });
  await f.db.apiIdempotencyRecord.update({ where: { id: copy.id }, data: { responseBody: copy.responseBody!.replace("A rose", "B rose") } });
  await f.denied(activate());
  await f.db.apiIdempotencyRecord.update({ where: { id: copy.id }, data: { responseBody: copy.responseBody } });
  // Another event needs a new observation of the page.
  const event = await f.db.urlCacheInvalidation.create({ data: { projectId: f.projectId, urlPath: "/en/other/", cacheKey: "f".repeat(40) } });
  await f.denied(activate());
  Object.assign(f.state, { cursor: String(event.id), answer: {} });
  await f.poll();
  await f.denied(activate());
  assert.deepEqual(await f.rows(), initial);
  await ready();

  // A failure after the rows were written leaves nothing behind.
  await f.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION edition_stop() RETURNS trigger AS $$ BEGIN
    IF NEW."projectId" = '${f.projectId}' THEN RAISE EXCEPTION 'stop'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await f.db.$executeRawUnsafe(`CREATE TRIGGER edition_stop BEFORE INSERT ON "UrlCacheInvalidation" FOR EACH ROW EXECUTE FUNCTION edition_stop()`);
  try {
    await assert.rejects(activate());
  } finally {
    await f.db.$executeRawUnsafe(`DROP TRIGGER edition_stop ON "UrlCacheInvalidation"`);
    await f.db.$executeRawUnsafe(`DROP FUNCTION edition_stop()`);
  }
  assert.deepEqual(await f.rows(), initial);
  assert.equal((await f.send({ step: "status", edition: a })).state, "staged");
  await activate();
  await f.apply(shownFirst);
  await f.poll();

  // A manual correction made after the first edition is never overwritten.
  const { updateProjectTranslationContent } = await import("@/lib/translation-workflow");
  const [edited] = await f.rows();
  await updateProjectTranslationContent({ projectId: f.projectId, translationId: edited.id, translatedText: "One rose", actorUserId: f.user.id,
    actor: { canManage: true, projectMemberId: null, langCode: null }, expectedUpdatedAt: edited.updatedAt });
  await f.denied(f.activate(b));
  assert.equal((await f.rows())[0].translatedText, "One rose");
});

test("a corrected copy replaces the waiting one, and project deletion removes every copy", options, async t => {
  const f = await fixture(t);
  const { a, b } = await f.stageBoth();
  await f.receive();
  const c = (await f.page("stage", second.with(0, "Our rose"), a)).edition as string;
  assert.equal((await f.send({ step: "status", edition: b })).state, "withdrawn");
  await f.denied(f.send({ step: "observe", edition: a }));
  assert.equal((await f.poll()).editions.copy.id, c);
  const d = (await f.page("stage", first.with(0, "Every rose"))).edition as string;
  assert.deepEqual((await f.poll()).editions.open, [d]);
  await f.denied(f.send({ step: "observe", edition: a }));
  const { deleteProjectWithAiSpendGuard } = await import("@/lib/ai-budget-project-deletion");
  await deleteProjectWithAiSpendGuard(f.projectId, f.user.id);
  assert.equal(await f.db.apiIdempotencyRecord.count({ where: { scope: { endsWith: f.projectId } } }), 0);
});

for (const [name, text] of [["accepted", "A __DEEPGLOT_GLOSSARY_1__"], ["rejected", "Provider text"]])
test(`a provider reply (${name}) that arrives after the switch does not mix editions`, options, async t => {
  const f = await fixture(t);
  let started!: () => void, release!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (_request, response) => {
    started();
    await gate;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ translations: [{ text }] }) } }] }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const prior = process.env.TRANSLATION_API_KEY;
  process.env.TRANSLATION_API_KEY = "local-fixture-key";
  t.after(() => {
    release();
    server.close();
    if (prior === undefined) delete process.env.TRANSLATION_API_KEY; else process.env.TRANSLATION_API_KEY = prior;
  });
  const { a } = await f.stageBoth();
  await f.receive();
  // A rule younger than the machine text makes the route ask the provider.
  await f.db.glossaryRule.create({ data: { projectId: f.projectId, langFrom: "de", langTo: "en", originalTerm: "Tulpe", translatedTerm: "tulip" } });
  await f.db.projectSettings.upsert({ where: { projectId: f.projectId },
    create: { projectId: f.projectId, ...provider(address.port) }, update: provider(address.port) });
  await f.send({ step: "observe", edition: a });
  await f.render();
  const reply = f.translate("0", source.slice(0, 3));
  await Promise.race([running, reply.then(() => assert.fail("the provider was not asked"))]);
  await f.send({ step: "activate", edition: a });
  release();
  assert.deepEqual((await reply).to_words, old.slice(0, 3));
  assert.deepEqual((await f.rows()).map(row => row.translatedText), first);
});

test("catching up, a visit elsewhere and a rebuilt site neither mix editions nor stop the feed", options, async t => {
  const f = await fixture(t);
  const earlier = await f.db.urlCacheInvalidation.create({ data: { projectId: f.projectId, urlPath: "/en/other/", cacheKey: "f".repeat(40) } });
  f.state.cursor = String(earlier.id);
  const { a, b } = await f.stageBoth();
  await f.receive();
  await f.activate(a);
  // Another page shows one of the texts before the installation has polled.
  const [rose] = await f.rows();
  await f.db.translationContext.create({ data: { translationId: rose.id, urlPath: "/en/other/" } });
  const entry = await f.apply(shownFirst);
  assert.deepEqual(entry.block.otherPaths, ["/en/other/"]);
  await f.poll();
  assert.equal((await f.send({ step: "status", edition: a })).state, "confirmed");
  await f.db.translationContext.deleteMany({ where: { translationId: rose.id, urlPath: "/en/other/" } });
  await f.activate(b);
  await f.apply([" A rose", ...second.slice(1)]);
  await f.poll();

  // The state is lost. Every older position withholds, none returns old texts.
  await f.rebuild();
  await f.poll();
  assert.deepEqual((await f.translate("0")).to_words, source);
  assert.deepEqual((await f.translate(String(earlier.id))).to_words, source);
  f.state.cursor = String(earlier.id);
  // The event of A brings A, not the texts of B under the position of A.
  const replayed = await f.apply(shownFirst);
  assert.deepEqual(replayed.block.members.map((m: { value: string }) => m.value), first);
  assert.deepEqual((await f.translate(f.state.cursor)).to_words, first);
  const last = await f.apply([" A rose", ...second.slice(1)]);
  assert.equal(last.block.edition, b);
  assert.deepEqual(last.block.members.map((m: { value: string }) => m.value), second);
  assert.deepEqual((await f.translate(f.state.cursor)).to_words, second);
  await f.poll();
  // The rebuilt installation can receive and confirm a successor.
  await f.page("observe", second.with(0, "One rose"), b);
  await f.render();
  const c = (await f.page("stage", second.with(0, "One rose"), b)).edition as string;
  await f.receive();
  await f.activate(c);
  assert.equal((await f.rows())[0].translatedText, "One rose");
});

test("a language that was removed and added again starts with a first edition", options, async t => {
  const f = await fixture(t);
  const old = await f.stageBoth();
  await f.receive();
  await f.activate(old.a);
  await f.apply(shownFirst);
  await f.poll();
  await f.recreate();
  assert.deepEqual((await f.translate(f.state.cursor)).to_words[0], "The tulip");
  await assert.rejects(f.send({ step: "status", edition: old.a }), "an edition of the removed language is reachable");
  const { a, b } = await f.stageBoth();
  assert.deepEqual((await f.poll()).editions.open, [a, b]);
  await f.receive();
  await f.activate(a);
  await f.apply(shownFirst);
  await f.poll();
  await f.activate(b);
  assert.deepEqual((await f.rows()).map(row => row.translatedText), second);
});

test("single events that are read again never bring a later edition forward", options, async t => {
  const f = await fixture(t);
  const { updateProjectTranslationContent } = await import("@/lib/translation-workflow");
  /** A single correction that is taken back leaves an ordinary machine text and two events. */
  const correctAndUndo = async (index: number) => {
    const row = (await f.rows())[index];
    const base = { projectId: f.projectId, translationId: row.id, actorUserId: f.user.id,
      actor: { canManage: true, projectMemberId: null, langCode: null } };
    const saved = await updateProjectTranslationContent({ ...base, translatedText: "Temporary", expectedUpdatedAt: row.updatedAt,
      reversible: { originalHash: row.originalHash, paths: [path] } });
    const revision = await f.db.translationContentRevision.findFirstOrThrow({ where: { translationId: row.id }, orderBy: { createdAt: "desc" } });
    await updateProjectTranslationContent({ ...base, translatedText: row.translatedText, expectedUpdatedAt: saved.updatedAt, undoRevisionId: revision.id });
    const { entries } = (await f.poll()).cacheInvalidations;
    assert.equal(entries.length, 2);
    Object.assign(f.state, { cursor: entries.at(-1).id, receipt: "", answer: {} });
    await f.poll();
  };
  await f.db.translationContext.createMany({ data: [{ translationId: (await f.rows())[2].id, urlPath: path }] });
  await correctAndUndo(1);
  const start = f.state.cursor;
  // The first edition keeps the third text, a later one changes it.
  const kept = first.with(2, old[2]), later = kept.with(2, "One leaf");
  await f.page("observe", kept);
  await f.render();
  const a = (await f.page("stage", kept)).edition as string;
  await f.page("stage", second, a);
  await f.receive();
  await f.activate(a);
  await f.apply(shownFirst.with(2, old[2]));
  await f.poll();
  const atA = f.state.cursor;
  await correctAndUndo(2);
  await f.page("observe", later, a);
  await f.render();
  const c = (await f.page("stage", later, a)).edition as string;
  await f.receive();
  await f.activate(c);
  await f.apply(shownFirst.with(2, "One leaf"));
  await f.poll();

  await f.rebuild();
  const { entries } = (await f.poll()).cacheInvalidations;
  assert.equal(entries.length, 2);
  assert.ok(entries.every((entry: object) => !("replacement" in entry)), "the text of an edition arrived before it");
  f.state.cursor = start;
  const replayed = await f.apply(shownFirst.with(2, old[2]));
  assert.equal(replayed.id, atA);
  const singles = (await f.poll()).cacheInvalidations.entries;
  assert.deepEqual(singles.map((entry: { replacement: { value: string } }) => entry.replacement.value), [old[2], old[2]]);
  assert.deepEqual((await f.translate(singles[1].id)).to_words, kept);
  f.state.cursor = singles[1].id;
  assert.equal((await f.apply(shownFirst.with(2, "One leaf"))).block.edition, c);
});

test("texts of an earlier group are refused before anything is stored", options, async t => {
  const f = await fixture(t);
  const [row] = await f.rows();
  const group = await f.db.urlCacheInvalidation.create({ data: { projectId: f.projectId, cacheKey: "block1:" + "e".repeat(64),
    urlPath: JSON.stringify({ ids: [row.id], writes: [row.id] }) } });
  const last = await f.db.urlCacheInvalidation.create({ data: { projectId: f.projectId, urlPath: "/en/other/", cacheKey: "f".repeat(40) } });
  f.state.cursor = String(last.id);
  await f.poll();
  await f.denied(f.page("observe", first));
  await f.db.urlCacheInvalidation.delete({ where: { id: group.id } });
  await f.page("observe", first);
});

test("a group after an active edition may only share a text the edition did not change", options, async t => {
  const f = await fixture(t);
  const { publishBlock } = await import("@/lib/wordpress-block");
  const { a } = await f.stageBoth();
  await f.receive();
  await f.activate(a);
  await f.apply(shownFirst);
  await f.poll();
  const other = "/en/other/";
  const own = await f.db.translation.create({ data: { projectId: f.projectId, originalText: "Nur dort", translatedText: "Only there",
    originalHash: computeTranslationHash("Nur dort", "de", "en"), source: "OPENAI", langFrom: "de", langTo: "en", wordCount: 2,
    contexts: { create: { urlPath: other } } } });
  const [rose, , , , edge] = await f.rows();
  /** Every group starts with "prepare". Later steps need this first event. */
  const prepare = async (name: string, ids: string[], writes: string[]) => {
    const contexts = await Promise.all(ids.map(async translationId => [f.digest((await f.db.translationContext.findMany({
      where: { translationId } })).map(context => context.urlPath).sort())]));
    const cacheKey = "block1:" + sha256(name);
    const stored = await f.db.$transaction(tx => publishBlock(tx, f.projectId, cacheKey, { stage: "prepare", path: other, ids, writes, contexts,
      client: sha256("client"), site: sha256("site"), intent: sha256(name) }));
    assert.equal(await f.db.urlCacheInvalidation.count({ where: { projectId: f.projectId, cacheKey } }), stored ? 1 : 0);
    return stored;
  };
  assert.equal(await prepare("changes a text the edition changed", [own.id, rose.id], [own.id, rose.id]), false);
  assert.equal(await prepare("changes a text the edition only shows", [own.id, edge.id], [own.id, edge.id]), false);
  assert.equal(await prepare("only shows a text the edition changed", [own.id, rose.id], [own.id]), false);
  assert.equal(await prepare("shares a text nobody changed", [own.id, edge.id], [own.id]), true);
});

test("an installation that loses its state before the first confirmation never gets the replaced text back", options, async t => {
  const f = await fixture(t);
  const { updateProjectTranslationContent } = await import("@/lib/translation-workflow");
  await f.poll();
  // Two ordinary single events before the edition, the last one right before it.
  const row = (await f.rows())[1];
  const base = { projectId: f.projectId, translationId: row.id, actorUserId: f.user.id,
    actor: { canManage: true, projectMemberId: null, langCode: null } };
  const saved = await updateProjectTranslationContent({ ...base, translatedText: "Temporary", expectedUpdatedAt: row.updatedAt,
    reversible: { originalHash: row.originalHash, paths: [path] } });
  const revision = await f.db.translationContentRevision.findFirstOrThrow({ where: { translationId: row.id }, orderBy: { createdAt: "desc" } });
  await updateProjectTranslationContent({ ...base, translatedText: row.translatedText, expectedUpdatedAt: saved.updatedAt, undoRevisionId: revision.id });
  const singles = (await f.poll()).cacheInvalidations.entries as { id: string; replacement?: object }[];
  assert.equal(singles.length, 2);
  assert.ok(singles.every(entry => entry.replacement));
  const [early, head] = singles.map(entry => entry.id);
  Object.assign(f.state, { cursor: head, receipt: "", answer: {} });

  const { a } = await f.stageBoth();
  await f.receive();
  await f.activate(a);
  const before = [...old.slice(0, 3), "Der Kleber", "At the edge"];
  // Nobody has received the edition yet, so every older page is still right.
  for (const cursor of ["0", early, head]) assert.deepEqual((await f.translate(cursor)).to_words, before);
  await f.apply(shownFirst);
  // Pages that were started right before the switch are finished as a whole.
  assert.deepEqual((await f.translate(head)).to_words, before);

  // Shown, not confirmed, everything lost. The new identifier is not accepted at first.
  const presence = { scope: "wordpress-chain-presence-v2", keyHash: f.digest(f.projectId) };
  const lease = await f.db.apiIdempotencyRecord.findFirstOrThrow({ where: presence });
  await f.rebuild();
  await f.db.apiIdempotencyRecord.updateMany({ where: presence, data: { leaseExpiresAt: lease.leaseExpiresAt, expiresAt: lease.expiresAt } });
  for (const cursor of ["0", early]) assert.deepEqual((await f.translate(cursor)).to_words, source);
  const replayed = (await f.poll()).cacheInvalidations.entries;
  assert.deepEqual(replayed.map((entry: { id: string }) => entry.id), [early, head]);
  assert.ok(replayed.every((entry: object) => !("replacement" in entry)), "a single event brought the replaced text back");
  for (const cursor of [early, head]) assert.deepEqual((await f.translate(cursor)).to_words, source);

  // Caught up and confirmed: a page from the time of the replay stays without the replaced text.
  await f.rebuild();
  f.state.cursor = head;
  assert.equal((await f.apply(shownFirst)).block.edition, a);
  await f.poll();
  assert.equal((await f.send({ step: "status", edition: a })).state, "confirmed");
  assert.deepEqual((await f.translate(head)).to_words, source);
  assert.deepEqual((await f.translate(f.state.cursor)).to_words, first);
});

test("the first event of a project: the replaced text ends when the edition is handed out", options, async t => {
  const f = await fixture(t);
  const { a } = await f.stageBoth();
  await f.receive();
  await f.activate(a);
  assert.deepEqual((await f.translate("0")).to_words, [...old.slice(0, 3), "Der Kleber", "At the edge"]);
  await f.apply(shownFirst);
  assert.deepEqual((await f.translate(f.state.cursor)).to_words, first);
  await f.rebuild();
  assert.deepEqual((await f.translate("0")).to_words, source);
  assert.equal((await f.apply(shownFirst)).block.edition, a);
  assert.deepEqual((await f.translate(f.state.cursor)).to_words, first);
});

test("each page with a first edition of its own keeps its replaced text away after a loss", options, async t => {
  const f = await fixture(t);
  const one = await f.stageBoth();
  await f.receive();
  await f.activate(one.a);
  await f.apply(shownFirst);
  await f.poll();
  const atFirst = f.state.cursor;

  const texts = ["Der Baum", "Die Wurzel"], wrong = ["The root", "The tree"], right = ["The tree", "The root"];
  await f.openArticle({ path: "/en/trees/", source: texts, order: [0, 1] }, wrong);
  await f.page("observe", right);
  await f.render();
  const a = (await f.page("stage", right)).edition as string;
  await f.page("stage", ["A tree", "A root"], a);
  await f.receive();
  await f.activate(a);
  // The other page is long confirmed, this one was not handed out yet.
  assert.deepEqual((await f.translate("0", texts)).to_words, wrong);
  assert.deepEqual((await f.translate("0")).to_words, source);
  await f.apply(right);
  assert.deepEqual((await f.translate(atFirst, texts)).to_words, wrong, "a running page lost its texts");

  await f.rebuild();
  assert.deepEqual((await f.translate("0", texts)).to_words, texts);
  assert.equal((await f.apply(shownFirst)).block.edition, one.a);
  assert.equal(f.state.cursor, atFirst);
  assert.deepEqual((await f.translate(atFirst)).to_words, first);
  assert.deepEqual((await f.translate(atFirst, texts)).to_words, texts);
  assert.equal((await f.apply(right)).block.edition, a);
  assert.deepEqual((await f.translate(f.state.cursor, texts)).to_words, right);
});

test("a stored switch that does not name its start never brings the replaced text back", options, async t => {
  const f = await fixture(t);
  const earlier = await f.db.urlCacheInvalidation.create({ data: { projectId: f.projectId, urlPath: "/en/other/", cacheKey: "f".repeat(40) } });
  f.state.cursor = String(earlier.id);
  const { a } = await f.stageBoth();
  await f.receive();
  await f.activate(a);
  const where = { scope: `wordpress-edition-switch-v1:${f.projectId}` };
  const record = await f.db.apiIdempotencyRecord.findFirstOrThrow({ where });
  const stored = JSON.parse(record.responseBody!);
  delete stored.after;
  await f.db.apiIdempotencyRecord.updateMany({ where, data: { responseBody: JSON.stringify(stored) } });
  for (const cursor of ["0", String(earlier.id)]) assert.deepEqual((await f.translate(cursor)).to_words, source);
  await f.apply(shownFirst);
  await f.poll();
  assert.equal((await f.send({ step: "status", edition: a })).state, "confirmed");
  assert.deepEqual((await f.translate(f.state.cursor)).to_words, first);
});

for (const step of [1, 2, 3])
test(`a loss noticed while a confirmation is being stored (step ${step}) stays noticed`, options, async t => {
  const f = await fixture(t);
  const { confirmSwitches, markReplayed } = await import("@/lib/translation-edition");
  const earlier = await f.db.urlCacheInvalidation.create({ data: { projectId: f.projectId, urlPath: "/en/other/", cacheKey: "f".repeat(40) } });
  f.state.cursor = String(earlier.id);
  const { a } = await f.stageBoth();
  await f.receive();
  await f.activate(a);
  await f.apply(shownFirst);
  const event = BigInt(f.state.cursor);
  // Another request reads the feed from the start before write 1, before write 2 or after both.
  let writes = 0;
  const lose = () => markReplayed(f.db, f.projectId, [event]);
  const records = new Proxy(f.db.apiIdempotencyRecord, { get: (target, name) => name !== "updateMany" ? Reflect.get(target, name)
    : async (query: Parameters<typeof target.updateMany>[0]) => {
      if (++writes === step) await lose();
      return target.updateMany(query);
    } });
  await confirmSwitches({ apiIdempotencyRecord: records }, f.projectId, event);
  assert.equal(writes, 2);
  if (step === 3) await lose();
  assert.equal((await f.send({ step: "status", edition: a })).state, "confirmed");
  assert.deepEqual((await f.translate(String(earlier.id))).to_words, source);
});
