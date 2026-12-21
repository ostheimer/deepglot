import { restoreGlossaryTerms, type GlossaryProtection } from "./glossary";
import type { TranslationResult } from "./translation-types";

export function germanToEnglish(from: string, to: string) {
  return /^de(?:[-_]|$)/i.test(from) && /^en(?:[-_]|$)/i.test(to);
}

// Equality alone is common for names, brands and text already in English.
// Treat a longer German sentence as unresolved, never as a replacement hint.
export function suspiciousMachineText(original: string, translated: string) {
  if (!translated.trim() || /__DEEPGLOT_GLOSSARY_|__DGSEG_/i.test(translated)) return true;
  if (original.trim() !== translated.trim()) return false;
  const words = original.toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.length >= 8 && new Set(words.filter(word =>
    /^(der|die|das|den|dem|ein|eine|einen|einem|und|oder|aber|nicht|ist|sind|wird|werden|für|mit|auf|zu|von|im|auch|sich|sie|wir|es|als|bei|nach|dass)$/.test(word)
  )).size >= 2;
}

export function usableSavedText(row: {
  isManual: boolean; workflowStatus: string; source: string;
  originalText: string; translatedText: string; langFrom: string; langTo: string;
}) {
  return row.isManual || row.workflowStatus === "APPROVED" ||
    row.source === "MANUAL" || row.source === "IMPORT" ||
    !germanToEnglish(row.langFrom, row.langTo) ||
    !suspiciousMachineText(row.originalText, row.translatedText);
}

type Pending = { index: number; protection: GlossaryProtection };

// Keep markers in the input seen by budget checks, chunking and count recovery.
// Distinct boundaries detect reordered or joined entries even with equal counts.
// They cannot prove semantic fidelity inside an otherwise intact pair.
export function prepareTranslationBatch(
  pending: Pending[], originals: string[], check: boolean, mock: boolean,
) {
  const markers = pending.map((_, i) =>
    check && !mock && pending.length > 1 ? `__DGSEG_${i}__` : "");
  const texts = pending.map(({ protection }, i) =>
    markers[i] + protection.protectedText + markers[i]);

  function restore(results: TranslationResult[]): string[] | null {
    if (results.length !== pending.length) return null;
    const translated: string[] = [];
    for (const [i, { index, protection }] of pending.entries()) {
      const original = originals[index];
      const result = results[i];
      if (result.originalFallback) {
        if (check) return null;
        translated.push(original);
        continue;
      }
      let text = result.text;
      const marker = markers[i];
      if (marker) {
        text = text.trim();
        if (!text.startsWith(marker) || !text.endsWith(marker)) return null;
        text = text.slice(marker.length, -marker.length);
      }
      if (check && protection.replacements.some(({ token }) =>
        text.split(token).length !== protection.protectedText.split(token).length
      )) return null;
      const restored = restoreGlossaryTerms(text, protection);
      if (check && suspiciousMachineText(original, restored)) return null;
      translated.push(restored);
    }
    return translated;
  }
  return { texts, restore };
}
