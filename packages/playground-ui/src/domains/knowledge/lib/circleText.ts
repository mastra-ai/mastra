const ELLIPSIS = '\u2026';

/** About how wide a letter of the UI font is, in ems, so a name that counts as fitting does fit. */
function letterWidth(letter: string): number {
  if (/[ijlI.,:;'|!]/.test(letter)) return 0.22;
  if (/[frt1"()[\]\s-]/.test(letter)) return 0.36;
  if (/[mM]/.test(letter)) return 0.92;
  if (/[W@%]/.test(letter)) return 1;
  if (/[A-Zw&\u2026]/.test(letter)) return 0.74;
  // Cyrillic, Hebrew and Arabic run a little wider than Latin; from Hangul on, a letter can be as wide as it is tall.
  const code = letter.charCodeAt(0);
  if (code >= 0x1100) return 1;
  if (code >= 0x400) return 0.7;
  return 0.57;
}

function textWidth(text: string): number {
  return Array.from(text).reduce((width, letter) => width + letterWidth(letter), 0);
}

function cutToWidth(word: string, maxEms: number): string {
  if (textWidth(word) <= maxEms) return word;
  // The circle can only wrap after a colon, so a cut part keeps its own.
  const ending = word.endsWith(':') ? `${ELLIPSIS}:` : ELLIPSIS;
  let kept = '';
  for (const letter of word) {
    if (kept && textWidth(kept + letter + ending) > maxEms) break;
    kept += letter;
  }
  return kept + ending;
}

/** The text with any word wider than the circle cut short with an ellipsis, so words never break mid-way. */
export function fitWords(text: string, maxEms: number): string {
  return text
    .split(/([^\S\u00a0\u202f]+|(?<=:))/)
    .map(word => (/^[^\S\u00a0\u202f]+$/.test(word) ? word : cutToWidth(word, maxEms)))
    .join('');
}

/**
 * How many lines the text wraps to at `maxEms` a line, the way the circle lays its name out: words kept whole,
 * breaking at spaces and after a colon (the circle puts a break opportunity there, with no space).
 */
export function wrappedLineCount(text: string, maxEms: number): number {
  const pieces = fitWords(text, maxEms)
    .split(/[^\S\u00a0\u202f]+/)
    .filter(Boolean)
    .flatMap(word => word.split(/(?<=:)/).map((part, index) => ({ part, spaced: index === 0 })));
  let lines = 0;
  let used = 0;
  for (const { part, spaced } of pieces) {
    const needed = used + textWidth(spaced ? ` ${part}` : part);
    if (used > 0 && needed <= maxEms) {
      used = needed;
      continue;
    }
    lines += 1;
    used = textWidth(part);
  }
  return lines;
}
