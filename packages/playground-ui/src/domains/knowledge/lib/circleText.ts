const ELLIPSIS = '\u2026';

/** How wide a letter of the UI font is, in ems, rounded up so a name that counts as fitting does fit. */
function letterWidth(letter: string): number {
  if (/[ijltfrI1.,:;'"|!()[\]\s-]/.test(letter)) return 0.35;
  if (/[mMW@%]/.test(letter)) return 0.95;
  if (/[A-Zw&\u2026]/.test(letter)) return 0.76;
  // Beyond Latin and Greek a letter can be as wide as the type is tall.
  if (/[^\u0000-\u03ff]/.test(letter)) return 1;
  return 0.58;
}

function textWidth(text: string): number {
  return Array.from(text).reduce((width, letter) => width + letterWidth(letter), 0);
}

function cutToWidth(word: string, maxEms: number): string {
  if (textWidth(word) <= maxEms) return word;
  let kept = '';
  for (const letter of word) {
    if (kept && textWidth(kept + letter + ELLIPSIS) > maxEms) break;
    kept += letter;
  }
  return kept + ELLIPSIS;
}

/** The text with any word wider than the circle cut short with an ellipsis, so words never break mid-way. */
export function fitWords(text: string, maxEms: number): string {
  return text
    .split(/(\s+|(?<=:))/)
    .map(word => (/^\s+$/.test(word) ? word : cutToWidth(word, maxEms)))
    .join('');
}

/**
 * How many lines the text wraps to at `maxEms` a line, the way the circle lays its name out: words kept whole,
 * breaking at spaces and after a colon (the circle puts a break opportunity there, with no space).
 */
export function wrappedLineCount(text: string, maxEms: number): number {
  const pieces = fitWords(text, maxEms)
    .split(/\s+/)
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
