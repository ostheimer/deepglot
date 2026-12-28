import { createHash, randomBytes } from "node:crypto";
import type { ApiIdempotencyRecord, Prisma } from "@prisma/client";
import { z } from "zod";
import { buildGlossaryProtection } from "./glossary";
import { displayText, openInstallation, reject, saveRows } from "./translation-chain";
import { suspiciousMachineText } from "./translation-pairing";
import { checkReversalRow, reversalInclude, safeValue, validControl } from "./translation-reversal";
import { computeTranslationHash } from "./translation-hash";
import { assertValidTranslationContent, TranslationWorkflowError } from "./translation-workflow";
import { canManageProjectForWrite } from "./project-access";
import { lockProjectRuntimeConfiguration } from "./project-runtime-configuration-lock";
import { wordpressCacheKey } from "./url-operations";
import { acknowledgedHead, blockOverlap, blockPrefix, digest, probeScope, publishBlock, type ChainClient } from "./wordpress-block";

/**
 * Editorial editions: complete, checked versions of one English page.
 *
 * An edition is staged as an immutable copy and delivered to the installation
 * without being visible. The first edition of a page can only be activated
 * once the installation has stored and read back this edition and its
 * successor. A successor never follows by itself.
 */
const FAR = new Date("2999-01-01T00:00:00Z");
/** Longer than any page render that began before the installation switched. */
const GRACE_MS = 10 * 60_000;
/** Waiting and active copies of all pages. An installation confirms each of them with every poll. */
const MAX_OPEN = 24;
const MAX_BYTES = 256 * 1024;

export const editionScope = (projectId: string) => `wordpress-edition-v1:${projectId}`;
export const editionSwitchScope = (projectId: string) => `wordpress-edition-switch-v1:${projectId}`;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().min(1).max(8000);
const base = {
  translationId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  originalHash: z.string().regex(/^[a-f0-9]{32}$/),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  expectedText: text,
};
const change = z.object({
  ...base,
  // The page shows the source where the stored machine text is unusable,
  // for example because of an open glossary placeholder.
  shown: z.literal("source").optional(),
  translatedText: text,
}).strict();
const control = z.object({
  ...base, control: z.literal(true),
  paths: z.array(z.string().min(1).max(2048)).max(8).transform(paths => [...paths].sort()),
}).strict();
const publicPath = /^\/en\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/;
const internalPath = /^\/en\/wp-(?:admin|includes|json|content)(?:\/|$)/i;
export const editionPath = z.string().max(2048).regex(publicPath).refine(path => !internalPath.test(path));
const site = { installation: z.string().uuid(), context: hash };

const pageSchema = z.object({
  step: z.enum(["observe", "stage"]), ...site,
  path: editionPath,
  // Every occurrence on the page in reading order, including repetitions.
  order: z.array(z.number().int().min(0).max(127)).min(1).max(256),
  previous: hash.optional(),
  items: z.array(z.union([change, control])).min(1).max(128),
}).strict().refine(({ items, order }) =>
  order.every(i => i < items.length) && new Set(order).size === items.length &&
  new Set(items.map(item => item.translationId)).size === items.length &&
  Buffer.byteLength(JSON.stringify(items)) <= 512 * 1024);
const storedSchema = z.object({
  step: z.enum(["observe", "activate", "status"]), ...site, edition: hash,
}).strict();
export const editionPatchSchema = z.object({ edition: z.union([pageSchema, storedSchema]) }).strict();
type Input = z.infer<typeof editionPatchSchema>["edition"];
type Page = z.infer<typeof pageSchema>;

type Member = {
  id: string; originalHash: string; cacheKey: string; updatedAt: string;
  /** Allowed observed paths of an unchanged control. Null for a text of this page only. */
  paths: string[] | null;
  /** Stored text and hash of the shown text before this edition. */
  before: string; shown: string;
  /** Stored text and shown text of this edition. */
  value: string; text: string;
};
type Edition = {
  version: 1; path: string; install: string; generation: string; site: string; context: string;
  previous: string | null; order: number[]; start: string; members: Member[];
};
type Loaded = Edition & { id: string; status: string };
type Records = Pick<Prisma.TransactionClient, "apiIdempotencyRecord">;
/**
 * ACTIVE: nobody can have shown the edition yet. DELIVERED: its event was
 * handed out at least once. CONFIRMED: the installation moved past it.
 */
type Switch = { edition: string; event: bigint; after: bigint; delivered: boolean; confirmed: boolean; graceUntil: Date;
  path: string; install: string; generation: string; hashes: string[] };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * The checksum both sides compare: one pair per occurrence in page order,
 * `[cacheKey, sha256(shown text)]`, as compact JSON. Nothing is normalized.
 */
export function editionChecksum(occurrences: [string, string][]) {
  return digest(occurrences.map(([key, shown]) => [key, sha256(shown)]));
}

function summary(edition: Loaded) {
  return {
    edition: edition.id, count: edition.order.length,
    checksum: editionChecksum(edition.order.map(i => [edition.members[i].cacheKey, edition.members[i].text])),
  };
}
type Summary = ReturnType<typeof summary>;

const receiptPattern = /^[a-f0-9]{64}:[1-9][0-9]{0,2}:[a-f0-9]{64}$/;
/** Sent with every poll, after the installation has read its stored copies back. */
export function parseEditionReceipts(value: string | null) {
  const list = (value ?? "").split(",").filter(Boolean);
  return list.length <= MAX_OPEN && list.every(entry => receiptPattern.test(entry)) ? list : [];
}
function received(chain: ChainClient | undefined, { edition, count, checksum }: Summary) {
  return !!chain?.editions.includes(`${edition}:${count}:${checksum}`);
}

/** The name of a copy is its digest, so a changed copy can never be used. */
function parse(record: Pick<ApiIdempotencyRecord, "keyHash" | "status" | "responseBody">): Loaded | null {
  try {
    const edition = JSON.parse(record.responseBody ?? "") as Edition;
    return digest(edition) === record.keyHash ? { ...edition, id: record.keyHash, status: record.status } : null;
  } catch {
    return null;
  }
}

async function readSwitches(db: Records, projectId: string): Promise<Switch[]> {
  const rows = await db.apiIdempotencyRecord.findMany({ where: { scope: editionSwitchScope(projectId) } });
  return rows.map(row => {
    const { after, ...stored } = JSON.parse(row.responseBody!) as Pick<Switch, "path" | "install" | "generation" | "hashes"> & { after?: string };
    const event = BigInt(row.ownerToken!);
    return {
      ...stored, edition: row.keyHash, event,
      // Without this field it is unknown whether the edition was handed out.
      // Then no older position gets the replaced text.
      after: after === undefined ? event : BigInt(after),
      delivered: row.status !== "ACTIVE" || after === undefined,
      confirmed: row.status === "CONFIRMED", graceUntil: row.leaseExpiresAt,
    };
  }).sort((a, b) => a.event < b.event ? -1 : 1);
}

async function readEdition(db: Records, projectId: string, id: string) {
  const record = await db.apiIdempotencyRecord.findUnique({
    where: { scope_keyHash: { scope: editionScope(projectId), keyHash: id } },
  });
  return record && parse(record);
}

async function readHistory(db: Records, projectId: string, switches: Switch[]) {
  const history: Loaded[] = [];
  for (const s of switches) history.push(await readEdition(db, projectId, s.edition) ?? reject());
  return history;
}

/** Staged copies and the active one of each page. Replaced editions are history. */
async function openEditions(db: Records, projectId: string, switches: Switch[]) {
  const latest = new Map(switches.map(s => [s.path, s.edition]));
  const replaced = switches.filter(s => latest.get(s.path) !== s.edition).map(s => s.edition);
  const records = await db.apiIdempotencyRecord.findMany({
    where: { scope: editionScope(projectId), status: "STAGED", keyHash: { notIn: replaced } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return records.map(parse).filter(edition => edition !== null);
}

/** One hidden copy per poll, until the installation confirms every one of them. */
export async function pendingEdition(db: Records, projectId: string, client: { site: string; chain?: ChainClient } | null) {
  const chain = client?.chain;
  if (!chain) return undefined;
  const own = (await openEditions(db, projectId, await readSwitches(db, projectId))).filter(edition =>
    edition.install === chain.install && edition.generation === chain.generation && edition.site === client.site);
  if (!own.length) return undefined;
  const next = own.find(edition => !received(chain, summary(edition)));
  return {
    open: own.map(edition => edition.id),
    ...(next ? { copy: {
      version: 1, id: next.id, previous: next.previous, path: next.path, generation: next.generation,
      order: next.order, count: next.order.length, checksum: summary(next).checksum,
      members: next.members.map(({ cacheKey, text }) => ({ cacheKey, text })),
    } } : {}),
  };
}

/**
 * The exact content of an activation event. Later edits and later editions
 * have their own events, so the position of an installation always names the
 * edition it shows. Nothing that happens to the rows can hold up the feed.
 */
export async function editionContent(
  db: Records & Pick<Prisma.TransactionClient, "translationContext">, projectId: string, id: string,
) {
  const edition = await readEdition(db, projectId, id);
  if (!edition) return null;
  // A text may have been seen on another page since the activation.
  const contexts = await db.translationContext.findMany({
    where: { translationId: { in: edition.members.filter(m => m.value !== m.before).map(m => m.id) }, urlPath: { not: edition.path } },
    distinct: ["urlPath"], orderBy: { urlPath: "asc" }, take: 100, select: { urlPath: true },
  });
  return {
    members: edition.members.map(({ cacheKey, value }) => ({ cacheKey, value })),
    otherPaths: contexts.map(c => c.urlPath).filter(path => publicPath.test(path) && !internalPath.test(path)),
  };
}

/** The installation has moved past the switch. Replies to older pages end soon after. */
export async function confirmSwitches(db: Records, projectId: string, cursor: bigint) {
  const scope = editionSwitchScope(projectId);
  const all = await db.apiIdempotencyRecord.findMany({
    where: { scope }, select: { id: true, ownerToken: true, status: true, leaseExpiresAt: true },
  });
  // It has lost its state and catches up. The older positions it reports from
  // now on do not belong to a page from before the switch.
  const now = new Date();
  const lost = all.filter(row => row.status === "CONFIRMED" && BigInt(row.ownerToken!) > cursor && row.leaseExpiresAt > now);
  if (lost.length) await db.apiIdempotencyRecord.updateMany({
    where: { id: { in: lost.map(row => row.id) } }, data: { leaseExpiresAt: now },
  });
  const ids = all.filter(row => row.status !== "CONFIRMED" && BigInt(row.ownerToken!) <= cursor).map(row => row.id);
  if (!ids.length) return;
  const open = { id: { in: ids }, status: { in: ["ACTIVE", "DELIVERED"] } };
  // A loss that was noticed, even right now by another request, stays noticed:
  // pages of the replay may still run. Only an untouched switch gets a grace period.
  await db.apiIdempotencyRecord.updateMany({
    where: { ...open, leaseExpiresAt: FAR }, data: { status: "CONFIRMED", leaseExpiresAt: new Date(Date.now() + GRACE_MS) },
  });
  await db.apiIdempotencyRecord.updateMany({ where: open, data: { status: "CONFIRMED" } });
}

/** Call before the content of an activation event leaves the service. From then on it may have been shown. */
export async function markDelivered(db: Records, projectId: string, edition: string) {
  await db.apiIdempotencyRecord.updateMany({
    where: { scope: editionSwitchScope(projectId), keyHash: edition, status: "ACTIVE" }, data: { status: "DELIVERED" },
  });
}

/**
 * An edition is activated only for an installation at the head of the feed.
 * Whoever still reads events before an edition that was already handed out
 * has lost its state. This also counts for an installation that is not (yet)
 * accepted again and therefore cannot confirm anything.
 */
export async function markReplayed(db: Records, projectId: string, events: bigint[]) {
  const now = new Date();
  await db.apiIdempotencyRecord.updateMany({
    where: { scope: editionSwitchScope(projectId), ownerToken: { in: events.map(String) },
      status: { in: ["DELIVERED", "CONFIRMED"] }, leaseExpiresAt: { gt: now } },
    data: { leaseExpiresAt: now },
  });
}

/**
 * Answers which text of an edited page belongs to a position in the event
 * feed: undefined if no later edition wrote or bound it, null if it must stay
 * open. Create the reader after the current rows were read: a row changed by
 * a switch then always comes with its switch.
 */
export async function editionReader(db: Records, projectId: string, generation: string | undefined) {
  const switches = (await readSwitches(db, projectId)).filter(s => s.generation === generation);
  const editions = new Map<string, Loaded | null>();
  return async (cursor: bigint, source: string): Promise<string | null | undefined> => {
    if (!switches.length) return undefined;
    const key = computeTranslationHash(source, "de", "en");
    const next = switches.find(s => s.event > cursor && s.hashes.includes(key));
    if (!next) return undefined;
    // An installation that has shown the edition and lost its state also
    // reports an older position, even if it never confirmed the switch. The
    // text from before the first edition would be wrong there. From the first
    // edition on, a position names the edition it shows.
    const edited = switches.some(s => s.path === next.path && s.event <= cursor);
    // Only the position right before the switch can belong to a page that was
    // started before it. Position 0 is also what a lost state looks like.
    const running = cursor > BigInt(0) && cursor >= next.after && next.graceUntil > new Date();
    if (!edited && next.delivered && !running) return null;
    if (!editions.has(next.edition)) editions.set(next.edition, await readEdition(db, projectId, next.edition));
    const before = editions.get(next.edition)?.members.find(member => member.originalHash === key)?.before;
    return before === undefined || suspiciousMachineText(source, before) ? null : before;
  };
}

/** A page rendered with an older group state must not receive a part of a newer edition. */
export async function textsBeforeSwitch(
  db: Records, projectId: string, generation: string | undefined, header: string | null, texts: string[],
) {
  const result = new Map<string, string | null>();
  if (header === null) return result;
  const before = await editionReader(db, projectId, generation);
  const cursor = /^\d{1,19}$/.test(header) ? BigInt(header) : BigInt(0);
  for (const source of new Set(texts)) {
    const text = await before(cursor, source);
    if (text !== undefined) result.set(source, text);
  }
  return result;
}

/** Every protected term must appear in the new text as often as in the source. */
export function keepsGlossary(original: string, value: string, rules: Parameters<typeof buildGlossaryProtection>[1]) {
  const { protectedText, replacements } = buildGlossaryProtection(original, rules);
  // Only the first letter may follow the position in the sentence.
  const lower = (term: string) => term.charAt(0).toLowerCase() + term.slice(1);
  const upper = (term: string) => term.charAt(0).toUpperCase() + term.slice(1);
  const needed = new Map<string, number>();
  for (const { token, translatedTerm } of replacements) {
    const term = lower(translatedTerm);
    needed.set(term, (needed.get(term) ?? 0) + protectedText.split(token).length - 1);
  }
  // As in the source: the longest term first, and each place serves only one.
  let rest = value;
  return [...needed].sort(([a], [b]) => b.length - a.length).every(([term, count]) => {
    let found = 0;
    for (const variant of new Set([term, upper(term)])) {
      const parts = rest.split(variant);
      found += parts.length - 1;
      rest = parts.join("\0");
    }
    return found >= count;
  });
}

type Row = Prisma.TranslationGetPayload<{ include: typeof reversalInclude }> & { latestRevision?: string };
const revisionId = (edition: string, row: string) => "edition1_" + digest([edition, row]);

/** Lock and read all texts of the page together. */
async function lockRows(tx: Prisma.TransactionClient, projectId: string, ids: string[]) {
  const locked = await tx.translation.findMany({ where: { projectId, id: { in: ids } }, select: { id: true } });
  if (locked.length !== ids.length) reject();
  await tx.$queryRaw`SELECT id FROM "Translation" WHERE "projectId" = ${projectId} AND id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT "translationId" FROM "TranslationContext" WHERE "translationId" = ANY(${ids}::text[]) ORDER BY "translationId", "urlPath" FOR UPDATE`;
  if (await tx.professionalTranslationOrderItem.findFirst({ where: { translationId: { in: ids } }, select: { id: true } })) reject();
  const rows: Row[] = await tx.translation.findMany({ where: { projectId, id: { in: ids } }, include: reversalInclude });
  const revisions = await tx.translationContentRevision.findMany({
    where: { translationId: { in: ids } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    distinct: ["translationId"], select: { id: true, translationId: true },
  });
  for (const row of rows) row.latestRevision = revisions.find(r => r.translationId === row.id)?.id;
  return ids.map(id => rows.find(row => row.id === id) ?? reject());
}

/**
 * The stored text is still exactly the bound one: either the unprotected
 * machine text from before, or the text the latest active edition wrote.
 */
function checkRow(row: Row, member: Pick<Member, "originalHash" | "updatedAt" | "paths" | "before">,
  path: string, history: Loaded[], rules: Parameters<typeof buildGlossaryProtection>[1]) {
  if (row.originalHash !== member.originalHash || row.translatedText !== member.before || row.originalText.length > 8000 ||
      row.originalHash !== computeTranslationHash(row.originalText, "de", "en") || row.langFrom !== "de" || row.langTo !== "en" ||
      row.assignedToId || row.workflowStatus !== "MACHINE" || row.metadata || row.project.exclusions.length) reject();
  if (member.paths) {
    const checked = checkReversalRow(row, rules, false, true);
    if (!checked || !validControl(checked, member.paths, path)) reject();
  } else if (row.contexts.some(c => c.urlPath !== path)) reject();
  const author = history.findLast(edition => edition.members.some(m => m.id === row.id && m.value !== m.before));
  if (author) {
    if (!row.isManual || row.source !== "MANUAL" || row.latestRevision !== revisionId(author.id, row.id)) reject();
  } else if (row.isManual || !["DEEPL", "OPENAI", "GOOGLE"].includes(row.source) ||
      row.updatedAt.getTime() !== Date.parse(member.updatedAt)) reject();
}

/** Ask the installation to report what the page shows right now. */
async function ask(tx: Prisma.TransactionClient, projectId: string, client: Client, intent: string, path: string, keys: string[]) {
  const until = new Date(Date.now() + 30 * 60_000);
  const probeId = { scope: probeScope, keyHash: digest(projectId) };
  const fields = {
    requestHash: intent, ownerToken: client.chain.install, status: "COMPLETED", leaseExpiresAt: until, expiresAt: until,
    responseBody: JSON.stringify({ after: String(client.head?.id ?? 0), path, keys, nonce: randomBytes(32).toString("hex"), client: client.identity }),
  };
  await tx.apiIdempotencyRecord.upsert({ where: { scope_keyHash: probeId }, create: { ...probeId, ...fields }, update: fields });
}

async function checkObservation(tx: Prisma.TransactionClient, projectId: string, client: Client,
  intent: string, context: string, shown: [string, string][]) {
  const proof = await tx.apiIdempotencyRecord.findUnique({
    where: { scope_keyHash: { scope: probeScope, keyHash: digest(projectId) } },
  });
  if (client.chain.context !== context || !client.chain.view || !proof?.responseBody || proof.requestHash !== intent ||
      proof.ownerToken !== client.chain.install || proof.expiresAt <= new Date()) reject();
  const probe = JSON.parse(proof.responseBody);
  if (probe.after !== String(client.head?.id ?? 0) || client.chain.view !== digest([probe.nonce, shown])) reject();
}

export const editionKey = (projectId: string, path: string) => blockPrefix + digest(["edition1", projectId, path]);
type Client = Awaited<ReturnType<typeof openInstallation>>;

async function stage(tx: Prisma.TransactionClient, projectId: string, actorUserId: string, client: Client, input: Page) {
  const { path, order, items, context } = input;
  const { install, generation } = client.chain;
  const ids = items.map(item => item.translationId);
  const rows = await lockRows(tx, projectId, ids);
  const rules = await tx.glossaryRule.findMany({ where: { projectId, langFrom: "de", langTo: "en" } });
  // Editions of a removed language ended with its texts.
  const switches = (await readSwitches(tx, projectId)).filter(s => s.path === path && s.generation === generation);
  const history = await readHistory(tx, projectId, switches);
  const active = history.at(-1);
  const previous = input.previous ? await readEdition(tx, projectId, input.previous) : null;
  // The first edition starts a page. Every other one names its predecessor:
  // the active one, or the first one while that is still waiting.
  if (input.previous ? !previous || previous.status !== "STAGED" || (active ? previous.id !== active.id : previous.previous !== null)
    : active) reject();

  const members = items.map((item, i): Member => {
    const row = rows[i];
    const shown = "shown" in item && item.shown;
    if (shown && !suspiciousMachineText(row.originalText, item.expectedText)) reject();
    const paths = "control" in item ? item.paths : null;
    checkRow(row, { originalHash: item.originalHash, updatedAt: item.expectedUpdatedAt, paths, before: item.expectedText }, path, history, rules);
    const value = "control" in item ? item.expectedText : item.translatedText;
    if (!("control" in item)) {
      assertValidTranslationContent(value);
      if (!safeValue(row.originalText, value) || !keepsGlossary(row.originalText, value, rules)) reject();
    }
    return {
      id: row.id, originalHash: row.originalHash, cacheKey: wordpressCacheKey("de", "en", row.originalText),
      updatedAt: row.updatedAt.toISOString(), paths,
      before: previous && !active ? previous.members[i]?.value ?? reject() : item.expectedText,
      shown: sha256(shown ? row.originalText : displayText(row.originalText, item.expectedText)),
      value, text: displayText(row.originalText, value),
    };
  });
  if (new Set(members.map(m => m.cacheKey)).size !== members.length || !members.some(m => m.value !== m.before) ||
      Buffer.byteLength(JSON.stringify(members.map(({ cacheKey, text }) => [cacheKey, text]))) > MAX_BYTES) reject();
  // An earlier group of these texts would refuse the switch later on.
  if (await blockOverlap(tx, projectId, editionKey(projectId, path),
    members.filter(m => m.value !== m.before).map(m => m.id), ids)) reject();
  const shown = order.map((i): [string, string] => [members[i].cacheKey, members[i].shown]);
  const start = digest([shown, context]);
  // An active edition may be followed on a rebuilt installation or after a
  // change of the page. A waiting pair must share everything it is bound to.
  if (previous && (previous.path !== path || previous.generation !== generation)) reject();
  if (previous && !active && (previous.install !== install || previous.site !== client.site || previous.context !== context || digest(previous.order) !== digest(order) ||
      digest(previous.members.map(m => [m.id, m.paths])) !== digest(members.map(m => [m.id, m.paths])) ||
      previous.start !== start)) reject();
  // The same observation serves this edition and its successor.
  const intent = digest(["edition-stage", projectId, actorUserId, client.identity, install, generation, path, order, context,
    items.map(item => [item.translationId, item.originalHash, item.expectedText, Date.parse(item.expectedUpdatedAt),
      "control" in item ? item.paths : item.shown ?? null])]);
  if (input.step === "observe") {
    await ask(tx, projectId, client, intent, path, members.map(m => m.cacheKey));
    return {};
  }
  await checkObservation(tx, projectId, client, intent, context, shown);

  const edition: Edition = { version: 1, path, install, generation, site: client.site, context,
    previous: previous?.id ?? null, order, start, members };
  const id = digest(edition);
  const scope = editionScope(projectId);
  const open = (await openEditions(tx, projectId, await readSwitches(tx, projectId))).filter(other => other.generation === generation);
  // A corrected copy replaces the waiting one it was meant to replace. The
  // old copy keeps its content, but can neither be delivered nor activated.
  const withdrawn = open.filter(other => other.path === path && other.id !== id && other.id !== active?.id &&
    (previous ? other.previous === previous.id : true) && !(other.previous === id));
  if (withdrawn.length) await tx.apiIdempotencyRecord.updateMany({
    where: { scope, keyHash: { in: withdrawn.map(other => other.id) } }, data: { status: "WITHDRAWN" },
  });
  const known = await tx.apiIdempotencyRecord.findUnique({ where: { scope_keyHash: { scope, keyHash: id } } });
  if (known) {
    if (!parse(known)) reject();
    if (known.status !== "STAGED") await tx.apiIdempotencyRecord.update({ where: { id: known.id }, data: { status: "STAGED" } });
  } else {
    if (open.length - withdrawn.length >= MAX_OPEN) reject();
    await tx.apiIdempotencyRecord.create({ data: {
      scope, keyHash: id, requestHash: id, status: "STAGED", ownerToken: install,
      responseBody: JSON.stringify(edition), expiresAt: FAR, leaseExpiresAt: FAR,
    } });
  }
  // Confirm what is stored, not what was sent.
  return summary(await readEdition(tx, projectId, id) ?? reject());
}

async function activate(tx: Prisma.TransactionClient, projectId: string, organizationId: string, actorUserId: string,
  client: Client, edition: Loaded, input: z.infer<typeof storedSchema>) {
  const { path, order, members } = edition;
  const all = await readSwitches(tx, projectId);
  const switches = all.filter(s => s.path === path && s.generation === edition.generation);
  const active = switches.at(-1);
  if (edition.status !== "STAGED" || edition.previous !== (active?.edition ?? null) || (active && !active.confirmed) ||
      edition.install !== client.chain.install || edition.generation !== client.chain.generation ||
      edition.site !== client.site || edition.context !== input.context) reject();
  const history = await readHistory(tx, projectId, switches);
  const needed = [edition];
  if (!active) {
    const successors = (await openEditions(tx, projectId, all)).filter(other => other.previous === edition.id);
    if (successors.length !== 1 || successors[0].start !== edition.start || successors[0].context !== edition.context ||
        successors[0].install !== edition.install) reject();
    needed.push(successors[0]);
  }
  if (!needed.every(copy => received(client.chain, summary(copy)))) reject();

  const rows = await lockRows(tx, projectId, members.map(m => m.id));
  const rules = await tx.glossaryRule.findMany({ where: { projectId, langFrom: "de", langTo: "en" } });
  members.forEach((member, i) => {
    checkRow(rows[i], member, path, history, rules);
    // A rule may have been added since the edition was staged.
    if (!member.paths && !keepsGlossary(rows[i].originalText, member.value, rules)) reject();
  });
  // A successor may have been staged before its predecessor was visible.
  const base = new Map(history.at(-1)?.members.map(m => [m.id, sha256(m.text)]));
  const shown = order.map((i): [string, string] => [members[i].cacheKey, base.get(members[i].id) ?? members[i].shown]);
  const intent = digest(["edition-activate", projectId, actorUserId, client.identity, edition.id]);
  if (input.step === "observe") return ask(tx, projectId, client, intent, path, members.map(m => m.cacheKey));
  await checkObservation(tx, projectId, client, intent, edition.context, shown);

  const missing = rows.filter((row, i) => !members[i].paths && !row.contexts.length);
  if (missing.length) await tx.translationContext.createMany({ data: missing.map(row => ({ translationId: row.id, urlPath: path })) });
  const writes = members.flatMap((member, i) => member.value === member.before ? [] : [{
    row: rows[i], target: member.value,
    plan: { source: "MANUAL" as const, revision: () => revisionId(edition.id, member.id) },
  }]);
  await saveRows(tx, projectId, organizationId, actorUserId, writes, true, "edition");
  const cacheKey = editionKey(projectId, path);
  if (!await publishBlock(tx, projectId, cacheKey, {
    stage: "editorial", edition: edition.id, client: client.identity, site: client.site,
    chain: { install: edition.install, generation: edition.generation, context: edition.context },
    writes: writes.map(w => w.row.id), ids: members.map(m => m.id), path, intent: edition.id,
    contexts: members.map(({ paths }) => paths
      ? [digest(paths), digest([...new Set([...paths, path])].sort())] : [digest([path])]),
  })) reject();
  const event = await tx.urlCacheInvalidation.findFirstOrThrow({ where: { projectId, cacheKey }, orderBy: { id: "desc" } });
  await tx.apiIdempotencyRecord.create({ data: {
    scope: editionSwitchScope(projectId), keyHash: edition.id, requestHash: edition.install, ownerToken: String(event.id),
    status: "ACTIVE", expiresAt: FAR, leaseExpiresAt: FAR, responseBody: JSON.stringify({
      path, install: edition.install, generation: edition.generation, hashes: members.map(m => m.originalHash),
      after: String(client.head?.id ?? 0),
    }),
  } });
  await tx.apiIdempotencyRecord.deleteMany({ where: { scope: probeScope, keyHash: digest(projectId) } });
}

async function status(tx: Prisma.TransactionClient, projectId: string, edition: Loaded) {
  const client = await acknowledgedHead(tx, projectId);
  const switches = await readSwitches(tx, projectId);
  const describe = (copy: Loaded) => {
    const active = switches.find(s => s.edition === copy.id);
    return { ...summary(copy), previous: copy.previous, received: received(client?.chain, summary(copy)),
      state: active ? active.confirmed ? "confirmed" : "active" : copy.status === "STAGED" ? "staged" : "withdrawn" };
  };
  const successors = (await openEditions(tx, projectId, switches)).filter(other => other.previous === edition.id);
  return { ...describe(edition), successors: successors.map(describe) };
}

export async function updateEdition(projectId: string, anchor: string, actorUserId: string, input: Input) {
  const { db } = await import("./db");
  return db.$transaction(async tx => {
    if (!actorUserId || !await canManageProjectForWrite(tx, actorUserId, projectId))
      throw new TranslationWorkflowError("FORBIDDEN", "A current project manager is required.");
    if (!("items" in input)) {
      const edition = await readEdition(tx, projectId, input.edition);
      if (!edition || edition.members[0].id !== anchor) reject();
      if (input.step === "status") return status(tx, projectId, edition);
      if (!await lockProjectRuntimeConfiguration(tx, projectId)) reject();
      // A repeated request has no further effect, even after a successor or
      // before the installation has reported back.
      if ((await readSwitches(tx, projectId)).some(s => s.edition === edition.id)) {
        return input.step === "activate" ? status(tx, projectId, edition) : reject();
      }
      const client = await openInstallation(tx, projectId, actorUserId, input.installation);
      const { organizationId } = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { organizationId: true } });
      await activate(tx, projectId, organizationId, actorUserId, client, edition, input);
      return status(tx, projectId, edition);
    }
    if (input.items[0].translationId !== anchor) reject();
    return stage(tx, projectId, actorUserId, await openInstallation(tx, projectId, actorUserId, input.installation), input);
  }, { timeout: 20000 });
}
