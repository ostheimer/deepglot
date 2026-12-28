import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { safeValue, sourceDisplayAllowed } from "./translation-reversal";
import { canonicalSiteIdentity, hasRuntimeSyncDomainConflict } from "./plugin-settings-sync";
import { computeTranslationHash } from "./translation-hash";
import { wordpressCacheKey } from "./url-operations";
import { confirmSwitches, editionContent, markDelivered, parseEditionReceipts } from "./translation-edition";

export const blockPrefix = "block1:";
const scope = "wordpress-block-ack-v1";
export function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

type Site = {
  domain: string;
  languages?: { id: string; langCode: string; isActive: boolean }[];
  settings?: {
    runtimeSyncApiKeyId: string | null;
    runtimeSyncSiteHost: string | null;
    runtimeSyncConflicts: string[];
  } | null;
};
function clientSite(project: Site, keyId: string) {
  const settings = project.settings;
  if (settings?.runtimeSyncApiKeyId && settings.runtimeSyncApiKeyId !== keyId) return null;
  if (hasRuntimeSyncDomainConflict(project.domain, settings?.runtimeSyncSiteHost, settings?.runtimeSyncConflicts)) return null;
  return canonicalSiteIdentity(settings?.runtimeSyncSiteHost || project.domain);
}

// An authenticated, expiring receipt for the last applied page. A version
// string alone is not an acknowledgement of a successful cache write.
const presenceScope = "wordpress-chain-presence-v2";
export const probeScope = "wordpress-chain-probe-v2";
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const installation = z.object({
  install: hash, generation: z.string().min(1).max(128),
  view: hash.nullable(), context: hash.nullable(),
  // Editions this installation has stored and just read back.
  editions: z.array(z.string().max(140)).default([]),
});
export type ChainClient = z.infer<typeof installation>;
export type BlockClient = { chain?: ChainClient; identity: string; site: string; synced: boolean; retireOnly?: boolean; pausedGeneration?: string };
// A competing installation with the same project credentials must not
// silently win by polling last. Keep one bounded registration per project.
async function registerInstallation(
  db: Pick<Prisma.TransactionClient, "apiIdempotencyRecord">, projectId: string,
  site: string, instance: string, until: Date,
) {
  const identity = { scope: presenceScope, keyHash: digest(projectId) };
  const requestHash = digest([site, instance]);
  const now = new Date();
  const lease = { status: "COMPLETED", expiresAt: until, leaseExpiresAt: until };
  await db.apiIdempotencyRecord.updateMany({
    where: { ...identity, expiresAt: { lte: now } }, data: { requestHash, ...lease },
  });
  const row = await db.apiIdempotencyRecord.upsert({
    where: { scope_keyHash: identity }, create: { ...identity, requestHash, ...lease },
    // A competing installation must not extend the absent owner's lifetime.
    update: { updatedAt: now },
  });
  if (row.requestHash !== requestHash) {
    await db.apiIdempotencyRecord.updateMany({
      where: { ...identity, requestHash: row.requestHash }, data: { status: "CONFLICT", leaseExpiresAt: until },
    });
    return false;
  }
  const renewed = await db.apiIdempotencyRecord.updateMany({
    where: { ...identity, requestHash, OR: [{ status: "COMPLETED" }, { leaseExpiresAt: { lte: now } }] },
    data: lease,
  });
  if (renewed.count === 1) return true;
  await db.apiIdempotencyRecord.updateMany({ where: { ...identity, requestHash }, data: { expiresAt: until } });
  return false;
}

export async function acknowledgePage(
  db: Pick<Prisma.TransactionClient, "apiIdempotencyRecord" | "apiKey">,
  key: { id: string; projectId: string; project: Site },
  query: URLSearchParams, cursor: bigint,
) {
  const retireOnly = query.get("cache_retire") === "1";
  if (!retireOnly && query.get("cache_ack") !== "1") return null;
  const identity = { scope, keyHash: digest(key.projectId) };
  const host = clientSite(key.project, key.id);
  const proof = query.get("block_receipt") ?? "";
  const capable = !!host && query.has("cache_after") && query.get("cache_values") === "1" && query.get("cache_blocks") === "1" &&
    canonicalSiteIdentity(query.get("cache_host")) === host && /^(?:[a-f0-9]{64})?$/.test(proof);
  if (!capable || (!key.project.settings?.runtimeSyncApiKeyId && await db.apiKey.count({
    where: { projectId: key.projectId, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
  }) !== 1)) {
    if (!retireOnly) await db.apiIdempotencyRecord.deleteMany({ where: identity });
    return null;
  }
  const client = {
    identity: digest([key.projectId, key.id, host]), site: digest([key.projectId, host]),
    synced: key.project.settings?.runtimeSyncApiKeyId === key.id && !!key.project.settings.runtimeSyncSiteHost,
  };
  const english = key.project.languages?.find(language => language.langCode === "en");
  if (retireOnly || (key.project.languages && !english?.isActive)) {
    // A real sync that sees English disappear revokes the previous receipt.
    // A read-only recovery probe must not create or change one.
    if (!retireOnly) await db.apiIdempotencyRecord.deleteMany({ where: identity });
    return { ...client, retireOnly: true, pausedGeneration: english?.isActive === false ? english.id : undefined };
  }
  const until = new Date(Date.now() + 30 * 60_000);
  const id = query.get("chain_install") ?? "";
  const chain = query.get("cache_chains") === "2" && english?.id && english.id === query.get("chain_generation") &&
    hash.safeParse(id).success && await registerInstallation(db, key.projectId, client.site, id, until) ? {
      install: digest([client.site, english.id, id]), generation: english.id,
      view: hash.safeParse(query.get("chain_view")).data ?? null,
      context: hash.safeParse(query.get("chain_context")).data ?? null,
      editions: query.get("cache_editions") === "1" ? parseEditionReceipts(query.get("edition_receipts")) : [],
    } : undefined;
  const fields = {
    responseBody: chain ? JSON.stringify(chain) : null,
    requestHash: digest([key.id, host, String(cursor), proof]), status: "COMPLETED",
    leaseExpiresAt: until, expiresAt: until,
  };
  await db.apiIdempotencyRecord.upsert({
    where: { scope_keyHash: identity }, create: { ...identity, ...fields }, update: fields,
  });
  if (chain) await confirmSwitches(db, key.projectId, cursor);
  return { ...client, chain };
}

export async function activeProbe(
  db: Pick<Prisma.TransactionClient, "apiIdempotencyRecord">, projectId: string,
  client: BlockClient | null, cursor: bigint,
) {
  if (!client?.chain) return;
  const row = await db.apiIdempotencyRecord.findUnique({
    where: { scope_keyHash: { scope: probeScope, keyHash: digest(projectId) } },
  });
  if (!row?.responseBody || row.expiresAt <= new Date() || row.ownerToken !== client.chain.install) return;
  const { after, nonce, path, keys, client: origin } = JSON.parse(row.responseBody);
  if (after !== String(cursor) || client.identity !== origin) return;
  return { nonce, path, keys, after, generation: client.chain.generation, expires: Math.floor(row.expiresAt.getTime() / 1000) };
}

export async function acknowledgedHead(tx: Prisma.TransactionClient, projectId: string) {
  const project = await tx.project.findUniqueOrThrow({
    where: { id: projectId }, select: { domain: true,
      settings: { select: { runtimeSyncApiKeyId: true, runtimeSyncSiteHost: true, runtimeSyncConflicts: true } },
      apiKeys: {
      where: { isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      select: { id: true },
    } },
  });
  const head = await tx.urlCacheInvalidation.findFirst({ where: { projectId }, orderBy: { id: "desc" } });
  const [receipt] = await tx.$queryRaw<{ requestHash: string; expiresAt: Date; responseBody: string | null }[]>`
    SELECT "requestHash", "expiresAt", "responseBody" FROM "ApiIdempotencyRecord"
    WHERE scope = ${scope} AND "keyHash" = ${digest(projectId)} FOR UPDATE
  `;
  const group = head?.cacheKey.startsWith(blockPrefix) ? head : null;
  // Older installations do not always have a recorded sync origin. In
  // that case require a single active key, never choose between clients.
  const keys = project.apiKeys.filter(key => clientSite(project, key.id));
  if (keys.length !== 1 || !receipt || receipt.expiresAt <= new Date()) return null;
  const site = clientSite(project, keys[0].id);
  if (!site) return null;
  const client = {
    identity: digest([projectId, keys[0].id, site]), site: digest([projectId, site]),
    synced: project.settings?.runtimeSyncApiKeyId === keys[0].id && !!project.settings.runtimeSyncSiteHost,
  };
  const matches = (proof: string) => receipt.requestHash === digest([keys[0].id, site, String(head?.id ?? 0), proof]);
  if (!matches(group ? pageProof(group) : "")) {
    // A client that has already consumed an old generation must not
    // attest to its discarded values when English is added again.
    const plan = group && readManifest(group);
    if (!group || !plan || !sameClient(plan, client) || !matches("") ||
        !await removedGeneration(tx, projectId, group, plan.ids)) return null;
  }
  let chain = receipt.responseBody ? installation.safeParse(JSON.parse(receipt.responseBody)).data : undefined;
  if (chain) {
    const [active] = await tx.$queryRaw<{ status: string; leaseExpiresAt: Date; expiresAt: Date }[]>`
      SELECT "status", "leaseExpiresAt", "expiresAt" FROM "ApiIdempotencyRecord"
      WHERE scope = ${presenceScope} AND "keyHash" = ${digest(projectId)} FOR UPDATE
    `;
    if (!active || active.expiresAt <= new Date() ||
        (active.status === "CONFLICT" && active.leaseExpiresAt > new Date())) chain = undefined;
  }
  return { head, identity: client.identity, site: client.site, chain };
}

const manifest = z.object({
  chain: z.object({ install: hash, generation: z.string().min(1).max(128), context: hash }).optional(),
  stage: z.enum(["prepare", "edit", "restore", "editorial"]),
  edition: hash.optional(),
  path: z.string().max(2048),
  ids: z.array(z.string().max(128)).min(1).max(128),
  versions: z.array(z.string().length(64)).min(1).max(128),
  client: z.string().length(64),
  site: z.string().length(64),
  writes: z.array(z.string()).min(1).max(128),
  contexts: z.array(z.array(z.string().length(64)).max(2)).max(128),
  keys: z.array(z.string().regex(/^[a-f0-9]{40}$/)).max(128),
  intent: z.string().length(64),
}).refine(m => (m.chain || (m.ids.length <= 16 && m.writes.length <= 8)) &&
  [m.contexts, m.versions, m.keys].every(list => list.length === m.ids.length));
type Event = { id: bigint; cacheKey: string; urlPath: string };
type Reader = Pick<Prisma.TransactionClient, "translation" | "$queryRaw">;
type FeedReader = Reader & Pick<Prisma.TransactionClient, "apiIdempotencyRecord" | "translationContext">;
function pageProof(event: Event) {
  return digest([String(event.id), event.cacheKey, event.urlPath]);
}
export function readManifest(event: Event) {
  if (!event.cacheKey.startsWith(blockPrefix)) return null;
  try { return manifest.parse(JSON.parse(event.urlPath)); } catch { return null; }
}

// Store references and a fingerprint only. Re-read all members and controls
// together. A changed, missing or oversized member invalidates the entire page.
async function snapshot(
  db: Reader, projectId: string,
  plan: Pick<z.infer<typeof manifest>, "ids" | "contexts"> & { versions?: string[] },
) {
  const { ids, contexts } = plan;
  const rows = await db.translation.findMany({
    where: { projectId, id: { in: ids } },
    select: {
      id: true, originalText: true, translatedText: true, originalHash: true,
      source: true, isManual: true, updatedAt: true, workflowStatus: true,
      assignedToId: true, langFrom: true, langTo: true,
      contexts: { take: 10, orderBy: { urlPath: "asc" }, select: { urlPath: true } },
      contentRevisions: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1,
        select: { id: true, afterText: true, actorUserId: true } },
    },
  });
  if (rows.length !== ids.length) return null;
  const ordered = ids.map(id => rows.find(row => row.id === id)!);
  const members = [];
  const versions = [];
  for (const [index, row] of ordered.entries()) {
    if (!row || row.langFrom !== "de" || row.langTo !== "en" ||
        row.originalHash !== computeTranslationHash(row.originalText, "de", "en") ||
        !contexts[index]?.includes(digest(row.contexts.map(context => context.urlPath).sort())) ||
        row.translatedText.length > 8000 || row.originalText.length > 8000) return null;
    // A status-only transition does not invalidate content. A subsequent
    // regular edit must have its own attributable, matching history row.
    const version = digest([row.id, row.originalHash, row.originalText, row.translatedText, row.source, row.isManual]);
    const [revision] = row.contentRevisions;
    if (plan.versions && version !== plan.versions[index] && !(
      row.isManual && row.source === "MANUAL" && revision?.actorUserId &&
      !/^(?:correct2|edition1)_/.test(revision.id) && revision.afterText === row.translatedText
    )) return null;
    versions.push(version);
    const cacheKey = wordpressCacheKey("de", "en", row.originalText);
    if (!row.isManual && sourceDisplayAllowed(row.originalText, row.translatedText)) {
      members.push({ cacheKey, useSource: true as const });
    } else if (safeValue(row.originalText, row.translatedText)) {
      members.push({ cacheKey, value: row.translatedText });
    } else return null;
  }
  if (new Set(members.map(m => m.cacheKey)).size !== ids.length ||
      Buffer.byteLength(JSON.stringify(members)) > 256 * 1024) return null;
  return { versions, members };
}

/** Two groups may share an unchanged control, never a write. */
export async function blockOverlap(
  tx: Prisma.TransactionClient, projectId: string, cacheKey: string, writes: string[], ids: string[],
) {
  const overlap = await tx.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM "UrlCacheInvalidation"
    WHERE "projectId" = ${projectId} AND "cacheKey" <> ${cacheKey}
      AND CASE WHEN "cacheKey" LIKE 'block1:%' THEN
        ("urlPath"::jsonb->'ids') ?| ${writes}::text[] OR
        ("urlPath"::jsonb->'writes') ?| ${ids}::text[]
      ELSE false END LIMIT 1
  `;
  return overlap.length > 0;
}

export async function publishBlock(
  tx: Prisma.TransactionClient, projectId: string, cacheKey: string,
  plan: Omit<z.infer<typeof manifest>, "versions" | "keys">,
) {
  // Under the project lock, reserve each changed member for one group.
  if ((plan.stage === "prepare" || plan.stage === "editorial") &&
      await blockOverlap(tx, projectId, cacheKey, plan.writes, plan.ids)) return false;
  const current = await snapshot(tx, projectId, plan);
  if (!current) return false;
  const urlPath = JSON.stringify({ ...plan, versions: current.versions, keys: current.members.map(member => member.cacheKey) });
  await tx.urlCacheInvalidation.create({ data: { projectId, cacheKey, urlPath } });
  return true;
}

function sameClient(plan: z.infer<typeof manifest>, client: BlockClient) {
  return plan.site === client.site && (plan.client === client.identity || client.synced);
}

// A retained event can outlive a removed language. Require both the end
// of that generation and the absence of every original member in one read.
// Ordinary deletions, a paused language or partial loss are insufficient.
async function removedGeneration(db: Reader, projectId: string, event: Event, ids: string[]) {
  const [retired] = await db.$queryRaw<{ id: bigint }[]>`
    SELECT e.id FROM "UrlCacheInvalidation" e
    WHERE e."projectId" = ${projectId} AND e.id = ${event.id}
      AND NOT EXISTS (SELECT 1 FROM "ProjectLanguage" l WHERE l."projectId" = e."projectId"
                      AND l."langCode" = 'en' AND l."createdAt" <= e."createdAt")
      AND NOT EXISTS (SELECT 1 FROM "Translation" t WHERE t."projectId" = e."projectId"
                      AND t.id = ANY(${ids}::text[]))
  `;
  return !!retired;
}

function chainParts(event: Event, path: string, receipt: string, generation: string,
  members: { cacheKey: string; value?: string; useSource?: true }[]) {
  const parts: string[] = [];
  for (let i = 0; i < members.length; i += 16) {
    const part = members.slice(i, i + 16).map(m => [m.cacheKey, m.useSource ? "source" :
      createHash("sha256").update(m.value!).digest("hex")]);
    parts.push(digest([String(event.id), path, receipt, generation, members.length, i / 16, part]));
  }
  return parts;
}

// An activated edition belongs to the page, not only to the installation that
// confirmed it. A rebuilt site of the same project may receive it as a whole.
async function editionPage(db: FeedReader, projectId: string, event: Event, client: BlockClient,
  plan: z.infer<typeof manifest>, edition: string) {
  if (!sameClient(plan, client)) return null;
  if (await removedGeneration(db, projectId, event, plan.ids)) return "retired" as const;
  if (client.pausedGeneration) return { pausedGeneration: client.pausedGeneration };
  const generation = plan.chain?.generation;
  if (!generation || client.chain?.generation !== generation) return null;
  const content = await editionContent(db, projectId, edition);
  if (!content) return null;
  await markDelivered(db, projectId, edition);
  const { otherPaths } = content;
  const members: { cacheKey: string; value?: string; useSource?: true }[] = content.members;
  const receipt = pageProof(event);
  return {
    id: String(event.id), urlPath: plan.path, targetLang: "en",
    cacheKey: wordpressCacheKey("de", "en", event.cacheKey),
    block: { version: 2, sourceLang: "de", receipt, generation, edition, otherPaths,
      parts: chainParts(event, plan.path, receipt, generation, members), count: members.length, members },
  };
}

export async function blockPage(db: FeedReader, projectId: string, event: Event, client: BlockClient) {
  const own = readManifest(event);
  if (own?.edition) return editionPage(db, projectId, event, client, own, own.edition);
  const [latest] = await db.$queryRaw<Event[]>`
    SELECT id, "cacheKey", "urlPath" FROM "UrlCacheInvalidation"
    WHERE "projectId" = ${projectId} AND "cacheKey" = ${event.cacheKey}
    ORDER BY id DESC LIMIT 1
  `;
  const plan = latest && readManifest(latest);
  // Key rotation permits replay only after a recorded sync from the same
  // installation. A different installation cannot consume the old block.
  if (!plan || !sameClient(plan, client)) return null;
  if (plan.chain && !client.retireOnly &&
      (client.chain?.install !== plan.chain.install || client.chain.generation !== plan.chain.generation)) {
    if (client.chain && client.chain.generation !== plan.chain.generation &&
        await removedGeneration(db, projectId, latest, plan.ids)) return "retired" as const;
    return null;
  }
  const current = client.retireOnly && !client.pausedGeneration ? null : await snapshot(db, projectId, plan);
  if (current && client.pausedGeneration) return { pausedGeneration: client.pausedGeneration };
  if (!current) {
    if (await removedGeneration(db, projectId, latest, plan.ids)) return "retired" as const;
    if (client.retireOnly && !client.pausedGeneration) return null;
    // A changed context, failed proof or oversized value is not a deletion.
    // Only retire a group when an absent member has a subsequent explicit
    // invalidation for its own digest in this project.
    const [deleted] = await db.$queryRaw<{ id: bigint }[]>`
      SELECT e.id FROM unnest(${plan.ids}::text[], ${plan.keys}::text[]) AS m(id, digest)
      JOIN "UrlCacheInvalidation" e ON e."projectId" = ${projectId}
        AND e.id > ${latest.id} AND e."cacheKey" = 'v2:en:' || m.digest
        AND e."urlPath" NOT LIKE '%#edit=%'
      WHERE NOT EXISTS (SELECT 1 FROM "Translation" t WHERE t.id = m.id AND t."projectId" = ${projectId})
      LIMIT 1
    `;
    return deleted ? "deleted" as const : null;
  }
  const receipt = pageProof(event);
  return {
    id: String(event.id), urlPath: plan.path, targetLang: "en",
    cacheKey: wordpressCacheKey("de", "en", event.cacheKey),
    block: { version: plan.chain ? 2 : 1, sourceLang: "de", receipt,
      ...(plan.chain ? { generation: plan.chain.generation,
        parts: chainParts(event, plan.path, receipt, plan.chain.generation, current.members) } : {}),
      count: current.members.length, members: current.members },
  };
}
