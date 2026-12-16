import { isSupportedTranslationLanguage } from "./supported-languages";

// Only flag positive evidence of a newly introduced script. Latin brands,
// numbers, punctuation, combining marks and isolated symbols are common in
// translated text. Do not equate "non-ASCII" with a translation error.
const scripts = [
  { letters: /\p{Script=Cyrillic}/u, targets: ["bg", "ru", "uk"] },
  { letters: /\p{Script=Greek}/u, targets: ["el"] },
  { letters: /\p{Script=Arabic}/u, targets: ["ar"] },
  { letters: /\p{Script=Han}/u, targets: ["zh", "ja", "ko"] },
  { letters: /\p{Script=Hiragana}|\p{Script=Katakana}/u, targets: ["ja"] },
  { letters: /\p{Script=Hangul}/u, targets: ["ko"] },
  { letters: /\p{Script=Hebrew}/u, targets: [] as string[] },
  { letters: /\p{Script=Devanagari}/u, targets: [] as string[] },
];

export function unexpectedTranslationScript(original: string, text: string, targetLang: string): boolean {
  const language = targetLang.toLowerCase().split(/[-_]/, 1)[0];
  if (text === original || !isSupportedTranslationLanguage(language)) return false;
  return scripts.some(({ letters, targets }) => {
    if (targets.includes(language) || !letters.test(text) || letters.test(original)) return false;
    let run = 0;
    for (const char of text) {
      if (/\p{Mark}/u.test(char)) continue;
      run = letters.test(char) && /\p{Letter}/u.test(char) ? run + 1 : 0;
      if (run >= 2) return true;
    }
    return false;
  });
}
