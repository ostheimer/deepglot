import { createHash, randomBytes } from "node:crypto";
import { Prisma, type Translation } from "@prisma/client";
import type { z } from "zod";
import type { blockPatchSchema } from "./translation-block";
import { canManageProjectForWrite } from "./project-access";
import { lockAndValidateProjectLanguageWrite } from "./project-runtime-configuration-lock";
import { checkReversalRow, reversalFor, reversalInclude, validControl } from "./translation-reversal";
import { assertValidTranslationContent, TranslationWorkflowError } from "./translation-workflow";
import { acknowledgedHead, blockPrefix, digest, probeScope, publishBlock, readManifest } from "./wordpress-block";
import { wordpressCacheKey } from "./url-operations";

type Patch = z.infer<typeof blockPatchSchema>;
type Input = Patch & { chain: NonNullable<Patch["chain"]> };
type Write = {
  row: Translation; target: string; plan: NonNullable<ReturnType<typeof reversalFor>>;
};

export function reject(): never {
  throw new TranslationWorkflowError("INVALID_TRANSITION", "The page, receipt or checked selection no longer matches.");
}

// Match HtmlTranslator::withSourceSpacing. Only hashes of rendered strings
// cross the observation boundary. Repeated positions are not deduplicated.
export function displayText(source: string, value: string) {
  const edge = /(^[\p{Z}\t-\r\u0085]+|[\p{Z}\t-\r\u0085]+$)/gu;
  const core = value.replace(edge, "");
  return source === value || !core ? source :
    (source.match(/^[\p{Z}\t-\r\u0085]*/u)?.[0] ?? "") + core +
    (source.match(/[\p{Z}\t-\r\u0085]*$/u)?.[0] ?? "");
}
export function displayHash(source: string, value: string) {
  return createHash("sha256").update(displayText(source, value)).digest("hex");
}

// Only for the unassigned machine subset checked below. Lock once and
// record the same per-item history, manual counters and audit attribution
// without multiplying database round trips by the number of segments.
export async function saveRows(tx: Prisma.TransactionClient, projectId: string, organizationId: string,
  actorUserId: string, writes: Write[], isManual: boolean, kind: string) {
  const values = writes.map(({ row, target, plan }) => Prisma.sql`(
    ${row.id}, ${target}, ${plan.source}::"TranslationSource", ${row.updatedAt}::timestamp
  )`);
  const changed = await tx.$queryRaw<Translation[]>`
    UPDATE "Translation" AS t
    SET "translatedText" = v.target, "isManual" = ${isManual}, source = v.provider,
        "updatedAt" = greatest(t."updatedAt" + interval '1 millisecond', clock_timestamp() AT TIME ZONE 'UTC')
    FROM (VALUES ${Prisma.join(values)}) AS v(id, target, provider, previous)
    WHERE t.id = v.id AND t."projectId" = ${projectId} AND t."updatedAt" = v.previous
    RETURNING t.*
  `;
  if (changed.length !== writes.length) reject();
  const saved = writes.map(({ row }) => changed.find(s => s.id === row.id)!);
  await tx.translationContentRevision.createMany({ data: writes.map(({ row, target, plan }, i) => ({
    id: plan.revision(saved[i]), translationId: row.id, actorUserId,
    beforeText: row.translatedText, afterText: target,
  })) });
  await tx.translationBatchLog.createMany({ data: saved.map(row => ({
    organizationId, projectId, provider: "manual", langFrom: "de", langTo: "en",
    totalWords: row.wordCount, manualWords: row.wordCount,
  })) });
  await tx.auditEvent.createMany({ data: saved.map(row => ({
    organizationId, projectId, projectIdSnapshot: projectId, actorUserId, category: "translation",
    action: "translation.content_updated", metadata: { affectedId: row.id, kind },
  })) });
  return saved.map(row => ({ translationId: row.id, updatedAt: row.updatedAt }));
}

/** Lock the project and accept only the one installation that has applied the latest event. */
export async function openInstallation(
  tx: Prisma.TransactionClient, projectId: string, actorUserId: string, installation: string,
) {
  if (!actorUserId || !await canManageProjectForWrite(tx, actorUserId, projectId))
    throw new TranslationWorkflowError("FORBIDDEN", "A current project manager is required.");
  if (!await lockAndValidateProjectLanguageWrite(tx, {
    projectId, sourceLanguages: ["de"], targetLanguages: ["en"],
  })) reject();
  const client = await acknowledgedHead(tx, projectId);
  if (!client?.chain) reject();
  const { chain } = client;
  // The manager obtains this public installation identifier independently
  // on the site. Runtime requests only disclose its one-way digest.
  const expected = createHash("sha256").update(installation).digest("hex");
  if (chain.install !== digest([client.site, chain.generation, expected])) reject();
  const language = await tx.projectLanguage.findFirst({ where: {
    projectId, id: chain.generation, langCode: "en", isActive: true, isVisible: true,
  } });
  if (!language || await tx.webhookEndpoint.findFirst({ where: { projectId, enabled: true }, select: { id: true } })) reject();
  return { ...client, chain };
}

export async function updateChain(projectId: string, anchor: string, actorUserId: string, input: Input) {
  const { db } = await import("./db");
  const { path, block, chain: { order, step } } = input;
  if (block[0].translationId !== anchor || !("translatedText" in block[0])) reject();
  const undo = !!block[0].undoRevisionId;
  return db.$transaction(async tx => {
    const client = await openInstallation(tx, projectId, actorUserId, input.chain.installation);
    const { install, generation, view, context } = client.chain;
    const ids = block.map(item => item.translationId);
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Translation" WHERE "projectId" = ${projectId} AND id IN (${Prisma.join(ids)})
      ORDER BY id FOR UPDATE
    `;
    if (locked.length !== ids.length) reject();
    const paths = await tx.$queryRaw<{ translationId: string }[]>`
      SELECT "translationId" FROM "TranslationContext" WHERE "translationId" IN (${Prisma.join(ids)})
      ORDER BY "translationId", "urlPath" LIMIT 1025 FOR UPDATE
    `;
    if (paths.length > 1024 || await tx.professionalTranslationOrderItem.findFirst({
      where: { translationId: { in: ids } }, select: { id: true },
    })) reject();
    const rows = await tx.translation.findMany({ where: { projectId, id: { in: ids } }, include: reversalInclude });
    const rules = await tx.glossaryRule.findMany({ where: { projectId, langFrom: "de", langTo: "en" } });
    const org = rows[0].project.organizationId;
    const binding = digest(["chain2", projectId, org, install, generation, path, order, block.map(item =>
      "control" in item ? item : [item.translationId, item.originalHash])]);
    const cacheKey = blockPrefix + binding;
    const intent = digest([binding, actorUserId, block, input.chain.context]);
    const proofIntent = digest([intent, client.identity]);
    const writes: Write[] = [];
    const missing: string[] = [];
    const contexts: string[][] = [];
    const members = block.map(item => {
      const row = rows.find(r => r.id === item.translationId);
      if (!row || row.originalHash !== item.originalHash || row.translatedText !== item.expectedText ||
          row.originalText.length > 8000 || row.updatedAt.getTime() !== Date.parse(item.expectedUpdatedAt)) reject();
      const control = "control" in item;
      const checked = checkReversalRow(row, rules, !control && !undo, control);
      if (!checked) reject();
      if (control) {
        if (!validControl(checked, item.paths, path)) reject();
        contexts.push([digest(item.paths), digest([...new Set([...item.paths, path])].sort())]);
      } else {
        assertValidTranslationContent(item.translatedText);
        if (!checked.paths.length && !undo) {
          // A candidate only. No path is persisted until both observations
          // and the authenticated preparation receipt have matched.
          missing.push(row.id);
          checked.paths = [path];
        }
        if (checked.paths.length !== 1 || checked.paths[0] !== path) reject();
        contexts.push([digest([path]), ...(!undo && !row.contexts.length ? [digest([])] : [])]);
        const plan = reversalFor(checked, {
          projectId, translationId: row.id, actorId: actorUserId, translatedText: item.translatedText,
          block: binding, undoRevisionId: item.undoRevisionId,
          reversible: undo ? undefined : { originalHash: row.originalHash, paths: [path] },
        });
        if (!plan) reject();
        writes.push({ row, target: item.translatedText, plan });
      }
      return [wordpressCacheKey("de", "en", row.originalText), displayHash(row.originalText, row.translatedText)];
    });
    const keys = members.map(m => m[0]);
    if (new Set(keys).size !== keys.length) reject();
    const current = await tx.urlCacheInvalidation.findFirst({ where: { projectId, cacheKey }, orderBy: { id: "desc" } });
    const prior = current && readManifest(current);
    if (undo ? prior?.stage !== "edit" : prior && prior.stage !== "prepare") reject();
    if (prior && !prior.chain) reject();
    if (step === "edit" && (!prior || prior.intent !== intent || client.head?.id !== current?.id)) reject();
    const probeId = { scope: probeScope, keyHash: digest(projectId) };
    const after = String(client.head?.id ?? 0);
    const ask = async (position: string) => {
      const nonce = randomBytes(32).toString("hex");
      const until = new Date(Date.now() + 30 * 60_000);
      const fields = {
        requestHash: proofIntent, ownerToken: install, status: "COMPLETED", leaseExpiresAt: until, expiresAt: until,
        responseBody: JSON.stringify({ after: position, path, keys, nonce, client: client.identity }),
      };
      await tx.apiIdempotencyRecord.upsert({
        where: { scope_keyHash: probeId }, create: { ...probeId, ...fields }, update: fields,
      });
    };
    if (step === "observe") {
      await ask(after);
      return [];
    }
    const proof = await tx.apiIdempotencyRecord.findUnique({ where: { scope_keyHash: probeId } });
    if (!context || context !== input.chain.context || !view || !proof?.responseBody || proof.requestHash !== proofIntent ||
        proof.ownerToken !== install || proof.expiresAt <= new Date()) reject();
    const probe = JSON.parse(proof.responseBody);
    if (probe.after !== after || view !== digest([probe.nonce, order.map(i => members[i])])) reject();
    if (prior && prior.chain?.context !== context) reject();
    // A prepared path may gain the authenticated observation, but it may
    // never disappear. The same guard applies when resuming an interruption.
    if (prior && block.some((item, i) => !("control" in item) &&
      !prior.contexts[i]?.includes(digest(missing.includes(item.translationId) ? [] : [path])))) reject();
    if (step === "prepare" && prior?.intent === intent && client.head?.id === current?.id) return [];

    if (step === "edit" && missing.length) {
      await tx.translationContext.createMany({ data: missing.map(translationId => ({ translationId, urlPath: path })) });
    }
    const changes = step === "prepare" ? [] : await saveRows(tx, projectId, org, actorUserId, writes, !undo, undo ? "restored" : "reversible");
    if (!await publishBlock(tx, projectId, cacheKey, {
      stage: step, client: client.identity, site: client.site, chain: { install, generation, context },
      writes: writes.map(w => w.row.id), ids, path, intent,
      contexts: step === "prepare" ? contexts : contexts.map((list, i) => "control" in block[i] ? list : [list[0]]),
    })) reject();
    if (step === "prepare") {
      const event = await tx.urlCacheInvalidation.findFirstOrThrow({ where: { projectId, cacheKey }, orderBy: { id: "desc" } });
      await ask(String(event.id));
    } else await tx.apiIdempotencyRecord.deleteMany({ where: probeId });
    return changes;
  }, { timeout: 20000 });
}
