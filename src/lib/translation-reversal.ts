import { createHash } from "node:crypto";
import type { Prisma, Translation, TranslationSource } from "@prisma/client";
import { buildGlossaryProtection, hasGlossaryProtection } from "./glossary";
import { computeTranslationHash } from "./translation-hash";
import { usableSavedText, suspiciousMachineText } from "./translation-pairing";
import { allPlaceholderQuality } from "./translation-quality";

export const MAX_TRANSLATION_CONTENT_LENGTH = 100_000;

type Version = Pick<
  Translation,
  | "id"
  | "projectId"
  | "originalText"
  | "langFrom"
  | "langTo"
  | "updatedAt"
  | "source"
  | "translatedText"
  | "workflowStatus"
  | "isManual"
  | "assignedToId"
>;
export type ReversibleEdit = { originalHash: string; paths: string[] };

const providers: TranslationSource[] = ["DEEPL", "OPENAI", "GOOGLE"];
function fingerprint(row: Version, extra: unknown) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.projectId,
        row.id,
        row.langFrom,
        row.langTo,
        row.originalText,
        row.translatedText,
        row.updatedAt.toISOString(),
        row.source,
        extra,
      ]),
    )
    .digest("hex");
}

// Only these two server-side transitions issue content-addressed revision IDs.
// No client-supplied state is used as provenance. The corresponding immutable
// history row must exist, even if an old event is replayed after audit retention.
export function correctionId(
  saved: Version,
  before: string,
  provider: TranslationSource,
  actorId: string,
  paths: string[],
  organizationId: string,
) {
  return "correct1_" + fingerprint(saved, [before, provider, actorId, [...paths].sort(), organizationId]);
}
export function restorationId(saved: Version) {
  return "restore1_" + fingerprint(saved, null);
}

export function safeValue(original: string, value: string) {
  return (
    value.length <= MAX_TRANSLATION_CONTENT_LENGTH &&
    !suspiciousMachineText(original, value) &&
    allPlaceholderQuality(original, value) !== "mismatch"
  );
}

export function replayableRestoration(row: Version & { contentRevisions: { id: string }[] }) {
  return (
    !row.isManual &&
    providers.includes(row.source) &&
    row.workflowStatus === "MACHINE" &&
    !row.assignedToId &&
    usableSavedText(row) &&
    safeValue(row.originalText, row.translatedText) &&
    row.contentRevisions.some((r) => r.id === restorationId(row))
  );
}

// Called with project and translation locked. Only the first, unassigned
// machine -> manual edit can be undone. Reject normal or older history.
export async function planReversal(
  tx: Prisma.TransactionClient,
  input: {
    projectId: string;
    translationId: string;
    actorId: string;
    translatedText: string;
    reversible?: ReversibleEdit;
    undoRevisionId?: string;
  },
) {
  const { projectId, translationId, actorId, reversible, undoRevisionId, translatedText } = input;
  const row = await tx.translation.findFirst({
    where: { projectId, id: translationId },
    include: {
      metadata: { select: { translationId: true } },
      contexts: { take: 101, select: { urlPath: true } },
      contentRevisions: { take: 2 },
      project: { select: { organizationId: true, exclusions: { take: 1, select: { id: true } } } },
    },
  });
  if (
    !row ||
    row.assignedToId ||
    row.workflowStatus !== "MACHINE" ||
    row.metadata ||
    row.project.exclusions.length ||
    row.langFrom !== "de" ||
    row.langTo !== "en" ||
    !row.contexts.length ||
    row.contexts.length > 100 ||
    row.translatedText === translatedText ||
    row.originalHash !== computeTranslationHash(row.originalText, row.langFrom, row.langTo) ||
    !safeValue(row.originalText, row.translatedText) ||
    !safeValue(row.originalText, translatedText)
  )
    return null;
  const paths = row.contexts.map((c) => c.urlPath).sort();
  // Strict subset of paths accepted by the client page-cache resolver.
  if (
    paths.some(
      (path) =>
        path.length > 2048 ||
        !/^\/en\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/.test(path) ||
        /^\/en\/wp-(?:admin|includes|json|content)(?:\/|$)/i.test(path),
    )
  )
    return null;
  if (await tx.professionalTranslationOrderItem.findFirst({ where: { translationId }, select: { id: true } }))
    return null;
  const rules = await tx.glossaryRule.findMany({
    where: { projectId, langFrom: row.langFrom, langTo: row.langTo },
  });
  if (hasGlossaryProtection(buildGlossaryProtection(row.originalText, rules))) return null;
  const org = row.project.organizationId;
  if (reversible && !undoRevisionId) {
    if (
      row.isManual ||
      !providers.includes(row.source) ||
      row.contentRevisions.length ||
      !usableSavedText(row) ||
      reversible.originalHash !== row.originalHash ||
      JSON.stringify([...reversible.paths].sort()) !== JSON.stringify(paths)
    )
      return null;
    return {
      source: "MANUAL" as const,
      revision: (saved: Version) => correctionId(saved, row.translatedText, row.source, actorId, paths, org),
    };
  }
  const [revision] = row.contentRevisions;
  if (
    reversible ||
    !row.isManual ||
    row.source !== "MANUAL" ||
    row.contentRevisions.length !== 1 ||
    revision.id !== undoRevisionId ||
    revision.actorUserId !== actorId ||
    revision.beforeText !== translatedText ||
    revision.afterText !== row.translatedText
  )
    return null;
  const source = providers.find(
    (p) => correctionId(row, revision.beforeText, p, actorId, paths, org) === revision.id,
  );
  if (!source || !usableSavedText({ ...row, translatedText, source, isManual: false })) return null;
  return { source, revision: restorationId };
}
