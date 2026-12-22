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
  block?: string,
) {
  const identity = [before, provider, actorId, [...paths].sort(), organizationId];
  return block ? "correct2_" + fingerprint(saved, [...identity, block])
    : "correct1_" + fingerprint(saved, identity);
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

// Only a proven exact source match may be represented as "use local source".
// This never makes suspect machine text replayable as a translation.
export function sourceDisplayAllowed(original: string, value: string) {
  return original === value && original.length <= 8000 && !!original.trim() &&
    !/__DEEPGLOT_GLOSSARY_|__DGSEG_|[<>]/i.test(original) &&
    allPlaceholderQuality(original, value) === "none";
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

export const reversalInclude = {
  metadata: { select: { translationId: true } },
  contexts: { take: 101, select: { urlPath: true } },
  contentRevisions: { take: 2 },
  project: { select: { organizationId: true, exclusions: { take: 1, select: { id: true } } } },
} as const;
type ReversalRow = Prisma.TranslationGetPayload<{ include: typeof reversalInclude }>;

export function checkReversalRow(
  row: ReversalRow | null, rules: Parameters<typeof buildGlossaryProtection>[1],
  allowSource = false, control = false,
) {
  if (
    !row ||
    row.assignedToId ||
    row.workflowStatus !== "MACHINE" ||
    row.metadata ||
    row.project.exclusions.length ||
    row.langFrom !== "de" ||
    row.langTo !== "en" ||
    row.contexts.length > 100 ||
    row.originalHash !== computeTranslationHash(row.originalText, row.langFrom, row.langTo) ||
    (!safeValue(row.originalText, row.translatedText) &&
      !(allowSource && !row.isManual && sourceDisplayAllowed(row.originalText, row.translatedText)))
  )
    return null;
  const paths = row.contexts.map((c) => c.urlPath).sort();
  // Strict subset of paths accepted by the client page-cache resolver.
  if (
    !control && paths.some(
      (path) =>
        path.length > 2048 ||
        !/^\/en\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/.test(path) ||
        /^\/en\/wp-(?:admin|includes|json|content)(?:\/|$)/i.test(path),
    )
  )
    return null;
  if (hasGlossaryProtection(buildGlossaryProtection(row.originalText, rules))) return null;
  return { row, paths };
}

async function checkedSegment(
  tx: Prisma.TransactionClient, projectId: string, translationId: string, allowSource = false, control = false,
) {
  const row = await tx.translation.findFirst({
    where: { projectId, id: translationId }, include: reversalInclude,
  });
  if (!row || await tx.professionalTranslationOrderItem.findFirst({ where: { translationId }, select: { id: true } }))
    return null;
  const rules = await tx.glossaryRule.findMany({
    where: { projectId, langFrom: row.langFrom, langTo: row.langTo },
  });
  return checkReversalRow(row, rules, allowSource, control);
}

// Read-only guards may lack a path. They never qualify a write to a pathless segment.
export async function matchesBlockControl(
  tx: Prisma.TransactionClient, projectId: string, translationId: string, expectedPaths: string[], blockPath: string,
) {
  const checked = await checkedSegment(tx, projectId, translationId, false, true);
  if (!checked) return false;
  return validControl(checked, expectedPaths, blockPath);
}

export function validControl(checked: { row: ReversalRow; paths: string[] }, expectedPaths: string[], blockPath: string) {
  const { row, paths } = checked;
  return !row.isManual && providers.includes(row.source) && !row.contentRevisions.length &&
    usableSavedText(row) && (JSON.stringify(paths) === JSON.stringify(expectedPaths) ||
      JSON.stringify([...new Set([...expectedPaths, blockPath])].sort()) === JSON.stringify(paths));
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
    block?: string;
  },
) {
  const { projectId, translationId, reversible } = input;
  const checked = await checkedSegment(tx, projectId, translationId, !!input.block && !!reversible);
  if (!checked || !checked.paths.length) return null;
  return reversalFor(checked, input);
}

export function reversalFor(
  checked: { row: ReversalRow; paths: string[] }, input: Parameters<typeof planReversal>[1],
) {
  const { actorId, reversible, undoRevisionId, translatedText } = input;
  const { row, paths } = checked;
  const sourceReturn = input.block && undoRevisionId && sourceDisplayAllowed(row.originalText, translatedText);
  if (row.translatedText === translatedText || (!safeValue(row.originalText, translatedText) && !sourceReturn)) return null;
  const org = row.project.organizationId;
  if (reversible && !undoRevisionId) {
    if (
      row.isManual ||
      !providers.includes(row.source) ||
      row.contentRevisions.length ||
      (!usableSavedText(row) && !(input.block && sourceDisplayAllowed(row.originalText, row.translatedText))) ||
      reversible.originalHash !== row.originalHash ||
      JSON.stringify([...reversible.paths].sort()) !== JSON.stringify(paths)
    )
      return null;
    return {
      source: "MANUAL" as const,
      revision: (saved: Version) => correctionId(saved, row.translatedText, row.source, actorId, paths, org, input.block),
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
    (p) => correctionId(row, revision.beforeText, p, actorId, paths, org, input.block) === revision.id,
  );
  if (!source || (!sourceReturn && !usableSavedText({ ...row, translatedText, source, isManual: false }))) return null;
  return { source, revision: restorationId };
}
