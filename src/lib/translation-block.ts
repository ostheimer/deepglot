import { Prisma } from "@prisma/client";
import { z } from "zod";
import { lockAndValidateProjectLanguageWrite } from "./project-runtime-configuration-lock";
import { canManageProjectForWrite } from "./project-access";
import { acknowledgedHead, blockPrefix, digest, publishBlock, readManifest } from "./wordpress-block";
import { matchesBlockControl, planReversal, sourceDisplayAllowed } from "./translation-reversal";
import { TranslationWorkflowError, updateProjectTranslationContentInTransaction } from "./translation-workflow";

const path = z.string().min(1).max(2048);
const text = z.string().min(1).max(8000);
const segment = z.object({
  translationId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  originalHash: z.string().regex(/^[a-f0-9]{32}$/),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  expectedText: text,
});
const change = segment.extend({
  translatedText: text,
  undoRevisionId: z.string().regex(/^correct2_[a-f0-9]{64}$/).optional(),
}).strict();
const control = segment.extend({ control: z.literal(true), paths: z.array(path).max(8).transform(paths => paths.sort()) }).strict();

export const blockPatchSchema = z.object({
  path,
  prepare: z.literal(true).optional(),
  block: z.array(z.union([change, control])).min(1).max(16),
}).strict().refine(({ block, prepare }) => {
  const writes = block.filter((item): item is z.infer<typeof change> => "translatedText" in item);
  return writes.length >= 1 && !(prepare && writes[0].undoRevisionId) && writes.length <= 8 && writes[0] === block[0] &&
    new Set(block.map(item => item.translationId)).size === block.length &&
    writes.every(item => !!item.undoRevisionId === !!writes[0].undoRevisionId) &&
    block.every(item => !("control" in item) || new Set(item.paths).size === item.paths.length);
});

function conflict(): never {
  throw new TranslationWorkflowError("INVALID_TRANSITION", "The block no longer matches its checked state.");
}

export async function updateTranslationBlock(
  projectId: string, anchor: string, actorUserId: string, input: z.infer<typeof blockPatchSchema>,
) {
  const { db } = await import("./db");
  const { block, path } = input;
  if (block[0].translationId !== anchor) conflict();
  // Bind the entire ordered selection, including the unchanged versions, to
  // every revision. A single undo or a partial/reordered selection cannot match.
  const selection = digest([path, block.map(item =>
    "control" in item
      ? [item.translationId, item.originalHash, Date.parse(item.expectedUpdatedAt), item.expectedText, item.paths]
      : [item.translationId, item.originalHash],
  )]);
  const intent = digest([actorUserId, block.map(item => "control" in item ? null :
    [item.translationId, Date.parse(item.expectedUpdatedAt), item.expectedText, item.translatedText])]);
  const undo = "undoRevisionId" in block[0] && !!block[0].undoRevisionId;
  return db.$transaction(async tx => {
    if (!actorUserId || !await canManageProjectForWrite(tx, actorUserId, projectId)) {
      throw new TranslationWorkflowError("FORBIDDEN", "A current project manager is required.");
    }
    if (!await lockAndValidateProjectLanguageWrite(tx, {
      projectId, sourceLanguages: ["de"], targetLanguages: ["en"],
    })) conflict();
    const client = await acknowledgedHead(tx, projectId);
    if (!client) conflict();
    const binding = digest([selection, client.identity]);
    const cacheKey = blockPrefix + binding;
    const previous = client.head?.cacheKey === cacheKey ? readManifest(client.head) : null;
    if (!input.prepare && !undo && (previous?.stage !== "prepare" || previous.intent !== intent)) conflict();
    const ids = Prisma.join(block.map(item => item.translationId));
    const locked = await tx.$queryRaw<Array<{
      id: string; updatedAt: Date; originalHash: string; translatedText: string; originalText: string;
    }>>`
      SELECT id, "updatedAt", "originalHash", "translatedText", "originalText"
      FROM "Translation" WHERE "projectId" = ${projectId} AND id IN (${ids})
      ORDER BY id FOR UPDATE
    `;
    if (locked.length !== block.length) conflict();
    const paths = await tx.$queryRaw<{ translationId: string }[]>`
      SELECT "translationId" FROM "TranslationContext" WHERE "translationId" IN (${ids})
      ORDER BY "translationId", "urlPath" LIMIT 137 FOR UPDATE
    `;
    if (paths.length > 136) conflict();
    for (const item of block) {
      const row = locked.find(r => r.id === item.translationId);
      if (!row || row.originalHash !== item.originalHash || row.translatedText !== item.expectedText ||
          row.updatedAt.getTime() !== Date.parse(item.expectedUpdatedAt)) conflict();
      if ("control" in item) {
        if (!await matchesBlockControl(tx, projectId, row.id, item.paths, path)) conflict();
      } else if (!sourceDisplayAllowed(row.originalText, item.undoRevisionId ? item.translatedText : item.expectedText)) {
        conflict();
      }
    }
    const changes = [];
    for (const item of block) {
      if ("control" in item) continue;
      if (input.prepare) {
        const plan = await planReversal(tx, {
          projectId, translationId: item.translationId, actorId: actorUserId, block: binding,
          reversible: { originalHash: item.originalHash, paths: [path] }, translatedText: item.translatedText,
        });
        if (!plan) conflict();
        continue;
      }
      const saved = await updateProjectTranslationContentInTransaction(tx, {
        projectId, actorUserId, actor: { canManage: true, projectMemberId: null, langCode: null },
        translationId: item.translationId, translatedText: item.translatedText,
        expectedUpdatedAt: new Date(item.expectedUpdatedAt),
        undoRevisionId: item.undoRevisionId,
        reversible: item.undoRevisionId ? undefined : { originalHash: item.originalHash, paths: [path] },
      }, { binding });
      changes.push(saved);
    }
    // One durable event, one cursor. Prepare the old snapshot first, then
    // require its authenticated receipt before switching the service.
    if (input.prepare && previous?.stage === "prepare" && previous.intent === intent) return [];
    if (!await publishBlock(tx, projectId, cacheKey, {
      stage: input.prepare ? "prepare" : undo ? "restore" : "edit",
      client: client.identity, site: client.site,
      writes: block.flatMap(item => "control" in item ? [] : [item.translationId]),
      // Contexts on read-only controls are evidence, never purge targets.
      contexts: block.map(item => "control" in item
        ? [digest(item.paths), digest([...new Set([...item.paths, path])].sort())] : [digest([path])]),
      path, ids: block.map(item => item.translationId), intent,
    })) conflict();
    return changes.map(({ id, updatedAt }) => ({ translationId: id, updatedAt }));
  }, { timeout: 20000 });
}
